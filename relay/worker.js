// The relay as a Cloudflare Worker (relay/wrangler.toml). JavaScript, not
// TypeScript, only because `cloudflare:sockets` exists on Workers alone and
// the repository's `deno check` would refuse the import; wrangler bundles
// relay.ts from here.
//
// Workers' connect() cannot reach Cloudflare's own addresses (sites behind
// Cloudflare), so those connects go through a container (container.ts).
import { connect } from "cloudflare:sockets";
import { connectVia, opened } from "./container.ts";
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

const connectTcp = (ip, port) => opened(connect({ hostname: ip, port }));

/** The containers there can be (container_worker.js), by name: the second
 * starts when the first is full. Each costs money while it runs. */
const CONTAINERS = ["egress-1", "egress-2"];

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
              opened(
                env.EGRESS.getByName(name).connect("container:1", {
                  allowHalfOpen: true,
                }),
              )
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
