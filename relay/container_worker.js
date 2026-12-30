// The containers that reach sites behind Cloudflare for the relay (worker.js),
// as a Worker of their own (relay/wrangler.containers.toml): it has no public
// address, and the relay, which has no Durable Object class, can still be
// rolled back.
import { DurableObject } from "cloudflare:workers";
import { CLOUDFLARE_NETS, opened, untilListening } from "./container.ts";
import EGRESS_PROGRAM from "./egress.cjs";
import { ALLOWED_PORTS } from "./policy.ts";

const PORT = 8080;
/** @type {import("./container.ts").EgressConfig} */
const EGRESS = {
  listen: PORT,
  nets: CLOUDFLARE_NETS,
  ports: [...ALLOWED_PORTS],
  max: 128,
  // The relay's own limit per caller, which it counts per isolate only.
  maxPerCaller: 32,
  // Past the relay's own times (15 seconds, 45 seconds, 5 minutes).
  connectMs: 20_000,
  stallMs: 60_000,
  idleMs: 6 * 60_000,
};
/** Within the relay's connect timeout. */
const START_MS = 12_000;
/** How long a container outlives this object, which Cloudflare ends a minute or
 * two after the last connection. */
const LINGER_MS = 60_000;

/** One container: starts it when it is needed, and passes connections on. */
export class RelayEgress extends DurableObject {
  /** Settles when the container listens. */
  #listening;

  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container.running) {
      ctx.blockConcurrencyWhile(() =>
        ctx.container.setInactivityTimeout(LINGER_MS)
      );
    }
  }

  #dial = () =>
    opened(
      this.ctx.container.getTcpPort(PORT).connect(`container:${PORT}`, {
        allowHalfOpen: true,
      }),
    );

  #up() {
    const { container } = this.ctx;
    if (!container.running) {
      container.start({
        image: "cloudflare/debian-trixie",
        instance: "lite",
        enableInternet: true,
        entrypoint: ["node", "-e", EGRESS_PROGRAM],
        env: { EGRESS: JSON.stringify(EGRESS) },
      });
      // No `container.monitor()`: while it waits, it keeps this object, and
      // with it the container, for up to 15 minutes.
      this.#listening = undefined;
    }
    this.#listening ??= container.setInactivityTimeout(LINGER_MS)
      .then(() => untilListening(this.#dial, START_MS))
      .catch((error) => {
        console.error(`egress container: ${error}`);
        this.#listening = undefined;
        throw error;
      });
    return this.#listening;
  }

  /** A connection lasts as long as this does. */
  async connect(socket) {
    let egress;
    try {
      await this.#up();
      egress = await this.#dial();
      // The container ends its side when the relay's ends or fails, so only
      // the way down says when all is done.
      socket.readable.pipeTo(egress.writable).catch(() => {});
      await egress.readable.pipeTo(socket.writable);
    } catch {
      // The stream stops without its last frame: a reset to the relay.
    } finally {
      await Promise.allSettled([socket.close(), egress?.close()]);
    }
  }
}

export default {
  fetch: () => new Response("not found\n", { status: 404 }),
};
