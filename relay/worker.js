// The relay as a Cloudflare Worker (relay/wrangler.toml). JavaScript, not
// TypeScript, only because `cloudflare:sockets` exists on Workers alone and
// the repository's `deno check` would refuse the import; wrangler bundles
// relay.ts from here.
//
// Workers' connect() cannot reach Cloudflare's own addresses (sites behind
// Cloudflare), so those connects go through a container (container.ts).
import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import { CLOUDFLARE_NETS, connectVia, untilListening } from "./container.ts";
import EGRESS_PROGRAM from "./egress.cjs";
import { ALLOWED_PORTS } from "./policy.ts";
import {
  createRelay,
  hostnamesOf,
  originsOf,
  siteverify,
  TURNSTILE_ACTION,
  workerConfigProblem,
} from "./relay.ts";

/** A name's A records through DNS over HTTPS (Workers have no resolver
 * API). */
async function resolve(name) {
  const response = await fetch(
    `https://cloudflare-dns.com/dns-query?name=${
      encodeURIComponent(name)
    }&type=A`,
    { headers: { accept: "application/dns-json" } },
  );
  if (!response.ok) throw new Error(`DoH ${response.status}`);
  const answer = await response.json();
  return (answer.Answer ?? []).filter((record) => record.type === 1)
    .map((record) => record.data);
}

/** `socket`, once it is up. */
async function opened(socket) {
  await socket.opened;
  return {
    readable: socket.readable,
    writable: socket.writable,
    close: () => socket.close(),
  };
}

const connectTcp = (ip, port) => opened(connect({ hostname: ip, port }));

/** The containers there can be, by name: the second starts when the first
 * is full. Each costs money while it runs. */
const CONTAINERS = ["egress-1", "egress-2"];
const CONNECTIONS_PER_CONTAINER = 128;
const EGRESS_PORT = 8080;
/** Within the relay's own connect timeout. */
const START_MS = 12_000;
/** How long a container outlives its last connection. */
const LINGER_MS = 60_000;

const toEgress = (host) => opened(host.connect(`egress:${EGRESS_PORT}`));

/** One container: starts it when it is needed, and passes connections on.
 * Only this Worker can reach it, through its binding. */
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

  #dial = () => toEgress(this.ctx.container.getTcpPort(EGRESS_PORT));

  #up() {
    const { container } = this.ctx;
    if (!container.running) {
      container.start({
        image: "cloudflare/debian-trixie",
        instance: "lite",
        enableInternet: true,
        entrypoint: ["node", "-e", EGRESS_PROGRAM],
        env: {
          EGRESS: JSON.stringify({
            listen: EGRESS_PORT,
            nets: CLOUDFLARE_NETS,
            ports: [...ALLOWED_PORTS],
            max: CONNECTIONS_PER_CONTAINER,
          }),
        },
      });
      container.monitor().catch((error) =>
        console.error(`egress container: ${error}`)
      );
      this.#listening = undefined;
    }
    this.#listening ??= container.setInactivityTimeout(LINGER_MS)
      .then(() => untilListening(this.#dial, START_MS))
      .catch((error) => {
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
      const up = socket.readable.pipeTo(egress.writable);
      const down = egress.readable.pipeTo(socket.writable);
      await Promise.race([down, up.then(() => down)]);
    } catch {
      // The stream stops without its last frame: a reset to the relay.
    } finally {
      await Promise.allSettled([socket.close(), egress?.close()]);
    }
  }
}

function upgrade() {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  return {
    socket: server,
    response: new Response(null, { status: 101, webSocket: client }),
  };
}

let relay;
let problem;

export default {
  fetch(request, env) {
    if (relay === undefined && problem === undefined) {
      // Fails closed: without a real secret, origins, the Turnstile secret
      // and the rate limiting binding nothing is served.
      problem = workerConfigProblem(env);
      if (problem === undefined) {
        relay = createRelay({
          secret: env.RELAY_SECRET,
          allowedOrigins: originsOf(env.RELAY_ORIGINS),
          resolve,
          connect: connectVia(
            connectTcp,
            CONTAINERS.map((name) => () =>
              toEgress(env.EGRESS.getByName(name))
            ),
          ),
          upgrade,
          // The rate limiting binding counts per Cloudflare location (not
          // globally), across that location's isolates, which the relay's
          // own per-isolate count cannot. Keyed like it: an IPv4 address,
          // or an IPv6 /64.
          allowToken: async (client) =>
            (await env.TOKEN_LIMITER.limit({ key: client })).success,
          verifyHuman: (response, address) =>
            siteverify(env.TURNSTILE_SECRET, response, address, {
              hostnames: hostnamesOf(originsOf(env.RELAY_ORIGINS)),
              action: TURNSTILE_ACTION,
            }),
        });
      } else {
        console.error(`relay not configured: ${problem}`);
      }
    }
    if (relay === undefined) {
      return new Response("relay not configured\n", { status: 503 });
    }
    // The caller's address as Cloudflare saw it: tokens are bound to it.
    return relay.handle(
      request,
      request.headers.get("CF-Connecting-IP") ?? undefined,
    );
  },
};
