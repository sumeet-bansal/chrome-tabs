/**
 * The native messaging host. Chrome starts it when the extension connects and ends it by
 * closing stdin. It serves the command on a Unix socket in the private state directory and
 * relays each request to the extension: stdout and stdin carry Chrome's framing, so nothing
 * else may write to stdout.
 */
import { chmodSync, rmSync } from "node:fs";

import type { Socket } from "bun";

import { describeError } from "../describe-error";
import { encodeLine, encodeNative, LineDecoder, NativeDecoder } from "../framing";
import { createLogger, Echo } from "../logger";
import { HOST_BINARY, LOGS_ENV, VERSION } from "../names";
import { acquireLock, commandOf } from "../lock";
import { ensurePrivateHome, hostLockPath, logsDir, socketPath } from "../paths";
import { SocketWriter } from "../socket-writer";
import {
  ClientRequestSchema,
  ExtensionMessageSchema,
  HostMethod,
  Method,
  type ClientRequest,
  type HostStatus,
} from "../protocol";

/** How long the host holds a request the extension has not answered. */
const RELAY_TIMEOUT_MS = 30_000;

const log = createLogger({
  dir: logsDir(),
  dirEnvVar: LOGS_ENV,
  filePrefix: HOST_BINARY,
  echo: Echo.Stderr,
});

type ClientState = { decoder: LineDecoder<typeof ClientRequestSchema>; writer: SocketWriter };
type Client = Socket<ClientState>;
type Relayed = { client: Client; clientId: number; timer: ReturnType<typeof setTimeout> };

const relayed = new Map<number, Relayed>();
let nextRelayId = 1;
let extensionVersion: string | null = null;
let connectedAt: string | null = null;

function reply(client: Client, message: object): void {
  client.data.writer.write(encodeLine(message));
}

function relay(client: Client, request: ClientRequest, method: Method): void {
  const id = nextRelayId++;
  let framed: Uint8Array;
  try {
    framed = encodeNative({ id, method, params: request.params });
  } catch (error) {
    reply(client, { id: request.id, error: { message: describeError(error) } });
    return;
  }
  const timer = setTimeout(() => {
    relayed.delete(id);
    reply(client, {
      id: request.id,
      error: { message: `the extension did not answer "${method}" within ${RELAY_TIMEOUT_MS} ms` },
    });
  }, RELAY_TIMEOUT_MS);
  relayed.set(id, { client, clientId: request.id, timer });
  process.stdout.write(framed);
}

function handle(client: Client, request: ClientRequest): void {
  switch (request.method) {
    case HostMethod.Status: {
      const status: HostStatus = { hostVersion: VERSION, extensionVersion, connectedAt };
      reply(client, { id: request.id, result: status });
      return;
    }
    case Method.Snapshot:
    case Method.Group:
    case Method.Ungroup:
    case Method.MoveTabs:
    case Method.MoveGroup:
    case Method.UpdateGroup:
    case Method.OpenTab:
    case Method.CloseTabs:
    case Method.FocusTab:
      relay(client, request, request.method);
  }
}

async function main(): Promise<void> {
  ensurePrivateHome();
  // One host per state directory: another Chrome profile's host may already serve it.
  const lock = acquireLock(hostLockPath(), (pid) => commandOf(pid)?.includes(HOST_BINARY) ?? false);
  if (!lock.acquired) {
    log.error("another host serves the socket; exiting", { holderPid: lock.holderPid });
    process.exit(1);
  }
  const path = socketPath();
  // Holding the lock, any socket left here belongs to a host that is gone.
  rmSync(path, { force: true });
  const server = Bun.listen<ClientState>({
    unix: path,
    socket: {
      open(client) {
        client.data = {
          decoder: new LineDecoder(ClientRequestSchema),
          writer: new SocketWriter(client),
        };
      },
      drain(client) {
        client.data.writer.flush();
      },
      data(client, chunk) {
        for (const decoded of client.data.decoder.push(chunk)) {
          if (decoded.success) handle(client, decoded.data);
          else log.warn("ignored a malformed request");
        }
      },
      close(client) {
        for (const [id, entry] of relayed) {
          if (entry.client === client) {
            clearTimeout(entry.timer);
            relayed.delete(id);
          }
        }
      },
    },
  });
  chmodSync(path, 0o600);
  log.info("host listening", { path, version: VERSION, origin: process.argv[2] });

  const shutdown = (reason: string): never => {
    log.info("host exiting", { reason });
    server.stop(true);
    rmSync(path, { force: true });
    lock.release();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  const decoder = new NativeDecoder(ExtensionMessageSchema);
  for await (const chunk of Bun.stdin.stream()) {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.success) {
        log.warn("ignored a malformed message from the extension");
        continue;
      }
      const message = decoded.data;
      if ("hello" in message) {
        extensionVersion = message.hello.version;
        connectedAt = new Date().toISOString();
        log.info("extension connected", { extensionVersion });
        continue;
      }
      const entry = relayed.get(message.id);
      if (!entry) continue;
      clearTimeout(entry.timer);
      relayed.delete(message.id);
      reply(entry.client, { ...message, id: entry.clientId });
    }
  }
  shutdown("stdin closed");
}

main().catch((error: unknown) => {
  log.error("host failed", { error: describeError(error) });
  process.exit(1);
});
