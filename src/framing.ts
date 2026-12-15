/**
 * The two wire framings: Chrome's native messaging (a 4-byte little-endian length, then UTF-8
 * JSON) between the extension and the host, and one JSON value per line between the host and
 * the command. Decoders parse each message with the schema they are given.
 */
import type * as z from "zod";

const HEADER_BYTES = 4;
/** Chrome refuses a message from the host above 1 MB. */
export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeNative(message: object): Uint8Array {
  const body = encoder.encode(JSON.stringify(message));
  if (body.length > MAX_NATIVE_MESSAGE_BYTES) {
    throw new Error(`message of ${body.length} bytes is over Chrome's native messaging limit`);
  }
  const framed = new Uint8Array(HEADER_BYTES + body.length);
  new DataView(framed.buffer).setUint32(0, body.length, true);
  framed.set(body, HEADER_BYTES);
  return framed;
}

/** One decoded message: its parse result, or the text that was not JSON. */
export type Decoded<T> = z.ZodSafeParseResult<T> | { success: false; notJson: string };

function parseJson<S extends z.ZodType>(schema: S, text: string): Decoded<z.output<S>> {
  try {
    return schema.safeParse(JSON.parse(text));
  } catch {
    return { success: false, notJson: text };
  }
}

export class NativeDecoder<S extends z.ZodType> {
  private buffered = new Uint8Array(0);

  constructor(private readonly schema: S) {}

  push(chunk: Uint8Array): Decoded<z.output<S>>[] {
    const joined = new Uint8Array(this.buffered.length + chunk.length);
    joined.set(this.buffered);
    joined.set(chunk, this.buffered.length);
    const messages: Decoded<z.output<S>>[] = [];
    let offset = 0;
    while (joined.length - offset >= HEADER_BYTES) {
      const length = new DataView(joined.buffer, offset).getUint32(0, true);
      if (joined.length - offset - HEADER_BYTES < length) break;
      const body = joined.subarray(offset + HEADER_BYTES, offset + HEADER_BYTES + length);
      messages.push(parseJson(this.schema, decoder.decode(body)));
      offset += HEADER_BYTES + length;
    }
    this.buffered = joined.slice(offset);
    return messages;
  }
}

export function encodeLine(message: object): string {
  return `${JSON.stringify(message)}\n`;
}

export class LineDecoder<S extends z.ZodType> {
  private buffered = "";
  // Streaming, so a character split across two chunks decodes whole.
  private readonly text = new TextDecoder();

  constructor(private readonly schema: S) {}

  push(chunk: Uint8Array): Decoded<z.output<S>>[] {
    const lines = (this.buffered + this.text.decode(chunk, { stream: true })).split("\n");
    this.buffered = lines.pop() ?? "";
    return lines.filter((line) => line.trim() !== "").map((line) => parseJson(this.schema, line));
  }
}
