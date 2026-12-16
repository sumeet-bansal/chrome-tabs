/**
 * The command's connection to the host: one request per line, each with its own deadline, and
 * a typed method per extension primitive.
 */
import type { Socket } from "bun";
import type * as z from "zod";

import { encodeLine, LineDecoder } from "./framing";
import { SocketWriter } from "./socket-writer";
import {
  HostMethod,
  HostStatusSchema,
  Method,
  methods,
  ReplySchema,
  SnapshotSchema,
  type HostStatus,
  type Params,
  type Reply,
  type Result,
  type Snapshot,
} from "./protocol";

export class NotConnectedError extends Error {}
export class TimeoutError extends Error {}
/** The extension refused or failed a request; the message says why. */
export class RemoteError extends Error {}
/** Chrome runs an extension or host from another build than the command. */
export class VersionError extends Error {}

/** The extension's primitives. */
export interface TabsApi {
  snapshot(): Promise<Snapshot>;
  group(params: Params<Method.Group>): Promise<Result<Method.Group>>;
  ungroup(params: Params<Method.Ungroup>): Promise<Result<Method.Ungroup>>;
  moveTabs(params: Params<Method.MoveTabs>): Promise<Result<Method.MoveTabs>>;
  moveGroup(params: Params<Method.MoveGroup>): Promise<Result<Method.MoveGroup>>;
  updateGroup(params: Params<Method.UpdateGroup>): Promise<Result<Method.UpdateGroup>>;
  openTab(params: Params<Method.OpenTab>): Promise<Result<Method.OpenTab>>;
  closeTabs(params: Params<Method.CloseTabs>): Promise<Result<Method.CloseTabs>>;
  focusTab(params: Params<Method.FocusTab>): Promise<Result<Method.FocusTab>>;
}

type Pending = { resolve: (reply: Reply) => void; reject: (error: Error) => void };

function settle(pending: Map<number, Pending>, reply: Reply): void {
  const entry = pending.get(reply.id);
  if (!entry) return;
  pending.delete(reply.id);
  entry.resolve(reply);
}

const NOT_CONNECTED =
  "Chrome is not connected: Chrome is closed, or the extension is not loaded or not running";

export class HostClient implements TabsApi {
  private nextId = 1;

  private constructor(
    private readonly socket: Socket,
    private readonly writer: SocketWriter,
    private readonly pending: Map<number, Pending>,
    private readonly timeoutMs: number,
  ) {}

  static async connect(path: string, timeoutMs: number): Promise<HostClient> {
    const decoder = new LineDecoder(ReplySchema);
    const pending = new Map<number, Pending>();
    const holder: { writer?: SocketWriter } = {};
    const socket = await Bun.connect({
      unix: path,
      socket: {
        drain() {
          holder.writer?.flush();
        },
        data(_socket, data) {
          for (const decoded of decoder.push(data)) {
            if (decoded.success) settle(pending, decoded.data);
          }
        },
        close() {
          const closed = new NotConnectedError(`${NOT_CONNECTED} (the host closed the connection)`);
          for (const entry of pending.values()) entry.reject(closed);
          pending.clear();
        },
      },
    }).catch(() => {
      throw new NotConnectedError(NOT_CONNECTED);
    });
    holder.writer = new SocketWriter(socket);
    return new HostClient(socket, holder.writer, pending, timeoutMs);
  }

  close(): void {
    this.socket.end();
  }

  status(): Promise<HostStatus> {
    return this.request(HostMethod.Status, {}, HostStatusSchema);
  }

  snapshot(): Promise<Snapshot> {
    return this.request(Method.Snapshot, {}, SnapshotSchema);
  }

  group(params: Params<Method.Group>): Promise<Result<Method.Group>> {
    return this.request(Method.Group, params, methods[Method.Group].result);
  }

  ungroup(params: Params<Method.Ungroup>): Promise<Result<Method.Ungroup>> {
    return this.request(Method.Ungroup, params, methods[Method.Ungroup].result);
  }

  moveTabs(params: Params<Method.MoveTabs>): Promise<Result<Method.MoveTabs>> {
    return this.request(Method.MoveTabs, params, methods[Method.MoveTabs].result);
  }

  moveGroup(params: Params<Method.MoveGroup>): Promise<Result<Method.MoveGroup>> {
    return this.request(Method.MoveGroup, params, methods[Method.MoveGroup].result);
  }

  updateGroup(params: Params<Method.UpdateGroup>): Promise<Result<Method.UpdateGroup>> {
    return this.request(Method.UpdateGroup, params, methods[Method.UpdateGroup].result);
  }

  openTab(params: Params<Method.OpenTab>): Promise<Result<Method.OpenTab>> {
    return this.request(Method.OpenTab, params, methods[Method.OpenTab].result);
  }

  closeTabs(params: Params<Method.CloseTabs>): Promise<Result<Method.CloseTabs>> {
    return this.request(Method.CloseTabs, params, methods[Method.CloseTabs].result);
  }

  focusTab(params: Params<Method.FocusTab>): Promise<Result<Method.FocusTab>> {
    return this.request(Method.FocusTab, params, methods[Method.FocusTab].result);
  }

  private async request<S extends z.ZodType>(
    method: Method | HostMethod,
    params: object,
    schema: S,
  ): Promise<z.output<S>> {
    const id = this.nextId++;
    const reply = await new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TimeoutError(`Chrome did not answer "${method}" within ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.writer.write(encodeLine({ id, method, params }));
    });
    if ("error" in reply) throw new RemoteError(reply.error.message);
    return schema.parse(reply.result);
  }
}
