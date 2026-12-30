/**
 * The relay's way to sites behind Cloudflare, which a Worker's own connect()
 * cannot reach: through a container (egress.cjs, run by worker.js) that makes
 * the TCP connection.
 *
 * What is said to the container, over one TCP connection per target: the line
 * `ip port\n`, then the page's bytes as they are. What it says back: one byte
 * ({@link CONNECTED}, {@link FULL}, or 3: refused), then the server's
 * bytes in frames, each a 32-bit big-endian length and that many bytes. A
 * frame of length 0 is the server's end; a stream that stops without one was
 * cut, so a container that dies does not look like a finished download.
 */
import { inNets } from "./policy.ts";
import {
  type RelayConnection,
  RelayFull,
  type RelayPlatform,
} from "./relay.ts";

/** Cloudflare's IPv4 networks, as https://www.cloudflare.com/ips-v4 lists
 * them (2026-12-30). IPv4 only, like the relay. */
export const CLOUDFLARE_NETS: readonly string[] = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];

/** What egress.cjs is started with, as JSON in its environment's `EGRESS`:
 * the port it listens on, the networks and ports it may connect to, and the
 * most connections it holds. */
export type EgressConfig = {
  listen: number;
  nets: readonly string[];
  ports: readonly number[];
  max: number;
};

const CONNECTED = 1;
const FULL = 2;

/** A new connection to a container. */
export type Dial = () => Promise<RelayConnection>;

/** A platform's `connect`: Cloudflare's addresses through the first of
 * `containers` with room, all others `direct`. Neither stands in for the
 * other. */
export function connectVia(
  direct: RelayPlatform["connect"],
  containers: readonly Dial[],
): RelayPlatform["connect"] {
  const isCloudflare = inNets(CLOUDFLARE_NETS.join(","));
  return (ip, port) =>
    isCloudflare(ip) ? connectThrough(containers, ip, port) : direct(ip, port);
}

/** Connect to `ip:port` through the first of `containers` with room; throws
 * {@link RelayFull} when none has. */
export async function connectThrough(
  containers: readonly Dial[],
  ip: string,
  port: number,
): Promise<RelayConnection> {
  for (const dial of containers) {
    const { socket, answer, take } = await ask(dial, `${ip} ${port}\n`);
    if (answer === CONNECTED) {
      return {
        readable: ReadableStream.from(frames(take)),
        writable: socket.writable,
        close: () => socket.close(),
      };
    }
    socket.close();
    if (answer !== FULL) throw new Error("refused");
  }
  throw new RelayFull();
}

/** Until the container behind `dial` answers, or `ms` have passed: then it
 * throws what the last try did. */
export async function untilListening(dial: Dial, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      // No target: any answer will do.
      (await ask(dial, "\n")).socket.close();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function ask(dial: Dial, line: string) {
  const socket = await dial();
  try {
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode(line));
    writer.releaseLock();
    const take = taker(socket.readable);
    return { socket, answer: (await take(1))[0], take };
  } catch (error) {
    socket.close();
    throw error;
  }
}

/** The next bytes of a stream: one at least, `most` at most. */
type Take = (most: number) => Promise<Uint8Array>;

function taker(readable: ReadableStream<Uint8Array>): Take {
  const reader = readable.getReader();
  let rest = new Uint8Array();
  return async (most) => {
    while (rest.length === 0) {
      const { done, value } = await reader.read();
      if (done) throw new Error("the container's stream was cut");
      rest = new Uint8Array(value);
    }
    const taken = rest.subarray(0, most);
    rest = rest.subarray(taken.length);
    return taken;
  };
}

async function* frames(take: Take): AsyncGenerator<Uint8Array> {
  for (;;) {
    let left = 0;
    for (let i = 0; i < 4; i++) left = left * 256 + (await take(1))[0];
    if (left === 0) return;
    while (left > 0) {
      const part = await take(left);
      left -= part.length;
      yield part;
    }
  }
}
