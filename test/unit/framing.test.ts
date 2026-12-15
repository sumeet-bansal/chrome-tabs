import { expect, test } from "bun:test";
import * as z from "zod";

import {
  encodeLine,
  encodeNative,
  LineDecoder,
  MAX_NATIVE_MESSAGE_BYTES,
  NativeDecoder,
} from "../../src/framing";
import { SocketWriter } from "../../src/socket-writer";

const Message = z.object({ id: z.number(), text: z.string() });

test("native framing survives arbitrary chunk boundaries", () => {
  const messages = [
    { id: 1, text: "one" },
    { id: 2, text: "två ✓" },
    { id: 3, text: "x".repeat(70_000) },
  ];
  const bytes = Buffer.concat(messages.map((message) => encodeNative(message)));
  for (const size of [1, 3, 4, 5, 1000, bytes.length]) {
    const decoder = new NativeDecoder(Message);
    const decoded = [];
    for (let offset = 0; offset < bytes.length; offset += size) {
      decoded.push(...decoder.push(bytes.subarray(offset, offset + size)));
    }
    expect(decoded.map((d) => (d.success ? d.data : undefined))).toEqual(messages);
  }
});

test("native framing writes a little-endian length", () => {
  const framed = encodeNative({ a: 1 });
  expect(new DataView(framed.buffer).getUint32(0, true)).toBe(framed.length - 4);
});

test("native framing refuses a message over Chrome's limit", () => {
  expect(() => encodeNative({ text: "x".repeat(MAX_NATIVE_MESSAGE_BYTES) })).toThrow(/limit/);
});

test("line framing splits on newlines and reports bad lines without throwing", () => {
  const decoder = new LineDecoder(Message);
  const text = `${encodeLine({ id: 1, text: "Lesezeichen ✓ 🗂" })}not json\n${encodeLine({ id: "x" })}`;
  const bytes = new TextEncoder().encode(text);
  // Every split point, including inside the multibyte characters.
  for (let split = 1; split < bytes.length; split++) {
    const fresh = new LineDecoder(Message);
    const decoded = [...fresh.push(bytes.subarray(0, split)), ...fresh.push(bytes.subarray(split))];
    expect(decoded[0]).toEqual({ success: true, data: { id: 1, text: "Lesezeichen ✓ 🗂" } });
  }
  const all = decoder.push(bytes);
  expect(all).toHaveLength(3);
  expect(all[0]?.success).toBe(true);
  expect(all[1]).toEqual({ success: false, notJson: "not json" });
  expect(all[2]?.success).toBe(false);
});

test("the socket writer keeps what the socket did not take until it drains", () => {
  const received: number[] = [];
  let room = 5;
  const writer = new SocketWriter({
    write(data) {
      const taken = Math.min(room, data.length);
      received.push(...data.subarray(0, taken));
      room -= taken;
      return taken;
    },
  });
  writer.write("hello world");
  expect(new TextDecoder().decode(new Uint8Array(received))).toBe("hello");
  room = 100;
  writer.flush();
  writer.write("!");
  expect(new TextDecoder().decode(new Uint8Array(received))).toBe("hello world!");
});
