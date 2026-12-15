import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";

import { HostClient, NotConnectedError, RemoteError, TimeoutError } from "../../src/client";
import { encodeLine } from "../../src/framing";
import { removeTempDirs, tempDir } from "../temp-dirs";

afterAll(removeTempDirs);

/** What the promise rejects with; fails the test when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

const socketIn = () => join(tempDir("ct-sock-"), "host.sock");

test("a missing socket is reported as not connected", async () => {
  expect(await rejection(HostClient.connect(socketIn(), 1000))).toBeInstanceOf(NotConnectedError);
});

test("a host that never answers times out", async () => {
  const path = socketIn();
  const server = Bun.listen({ unix: path, socket: { data() {} } });
  try {
    const client = await HostClient.connect(path, 200);
    const started = performance.now();
    expect(await rejection(client.snapshot())).toBeInstanceOf(TimeoutError);
    expect(performance.now() - started).toBeLessThan(1000);
    client.close();
  } finally {
    server.stop(true);
  }
});

test("a host that hangs up fails pending requests as not connected", async () => {
  const path = socketIn();
  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket) {
        socket.end();
      },
    },
  });
  try {
    const client = await HostClient.connect(path, 5000);
    expect(await rejection(client.snapshot())).toBeInstanceOf(NotConnectedError);
  } finally {
    server.stop(true);
  }
});

test("an error reply rejects with its message, and a malformed result is not accepted", async () => {
  const path = socketIn();
  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket, chunk) {
        const { id, method } = JSON.parse(chunk.toString());
        socket.write(
          method === "group"
            ? encodeLine({ id, error: { message: "tab 5 is pinned" } })
            : encodeLine({ id, result: { windows: "nope" } }),
        );
      },
    },
  });
  try {
    const client = await HostClient.connect(path, 5000);
    expect(await rejection(client.group({ tabIds: [5], windowId: 1 }))).toBeInstanceOf(RemoteError);
    expect(await rejection(client.snapshot())).toBeInstanceOf(Error);
    client.close();
  } finally {
    server.stop(true);
  }
});
