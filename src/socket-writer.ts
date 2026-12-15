/**
 * Writes to a Bun socket without losing data: `socket.write` sends what fits in the kernel
 * buffer and returns the count, so the rest waits here until the socket's `drain` handler
 * calls `flush`.
 */
const encoder = new TextEncoder();

export type Writable = { write(data: Uint8Array): number };

export class SocketWriter {
  private pending = new Uint8Array(0);

  constructor(private readonly socket: Writable) {}

  write(text: string): void {
    const bytes = encoder.encode(text);
    const joined = new Uint8Array(this.pending.length + bytes.length);
    joined.set(this.pending);
    joined.set(bytes, this.pending.length);
    this.pending = joined;
    this.flush();
  }

  flush(): void {
    if (this.pending.length === 0) return;
    const written = this.socket.write(this.pending);
    this.pending = this.pending.slice(Math.max(0, written));
  }
}
