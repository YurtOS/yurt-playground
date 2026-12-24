/**
 * The relay under Deno: what the playground's tests run, and a way to run
 * one locally.
 *
 *   RELAY_SECRET=... RELAY_ORIGINS=http://127.0.0.1:4173 \
 *     TURNSTILE_SECRET=... \
 *     deno run --allow-net --allow-env relay/deno.ts [port]
 *
 * And a relay someone runs for their own page, on their own network
 * (docs/SELF_HOSTED_RELAY.md): `RELAY_HUMAN_CHECK=none` in place of
 * `TURNSTILE_SECRET`, `RELAY_PORTS` and `RELAY_PRIVATE_NETS` for what tabs
 * may reach, `RELAY_HOSTNAME` for the address it listens on, `RELAY_LOG=1` for
 * a record of what they reached.
 */
import { type Reach, reachOf } from "./policy.ts";
import {
  configProblem,
  createRelay,
  hostnamesOf,
  type Limits,
  originsOf,
  type RelayConnection,
  type RelayEvent,
  type RelayPlatform,
  type RelayWebSocket,
  siteverify,
  TURNSTILE_ACTION,
  TURNSTILE_TEST_SECRETS,
} from "./relay.ts";

/** A server WebSocket that queues `send`/`close` until it is open: Deno
 * refuses both while the handshake is still going out. */
function openWhenReady(socket: WebSocket): RelayWebSocket {
  socket.binaryType = "arraybuffer";
  let ready = socket.readyState === WebSocket.OPEN;
  const queued: (() => void)[] = [];
  socket.addEventListener("open", () => {
    ready = true;
    for (const action of queued.splice(0)) action();
  });
  const when = (action: () => void) => ready ? action() : queued.push(action);
  return {
    send: (data) => when(() => socket.send(data)),
    close: (code, reason) =>
      when(() => {
        if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
      }),
    addEventListener: (type: string, listener: (event: never) => void) =>
      socket.addEventListener(type, listener as EventListener),
  } as RelayWebSocket;
}

/** Names, connections and WebSockets as Deno has them: this relay's, and the
 * self-hosted server's (server/server.ts). */
export const DENO_PLATFORM: Pick<
  RelayPlatform,
  "resolve" | "connect" | "upgrade"
> = {
  async resolve(name) {
    try {
      return await Deno.resolveDns(name, "A");
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return [];
      throw error;
    }
  },
  async connect(ip, port) {
    const conn = await Deno.connect({ hostname: ip, port });
    return {
      readable: conn.readable,
      writable: conn.writable,
      close: () => conn.close(),
    };
  },
  upgrade(request) {
    const { socket, response } = Deno.upgradeWebSocket(request);
    return { socket: openWhenReady(socket), response };
  },
};

export type DenoRelayOptions = {
  secret: string;
  allowedOrigins: string[];
  /** Turnstile's secret: Cloudflare's always-pass test secret
   * ({@link TURNSTILE_TEST_SECRET}) for local runs. */
  turnstileSecret?: string;
  /** "none": no Turnstile; every page on `allowedOrigins` gets a token. */
  humanCheck?: "none";
  /** What tabs may reach; public addresses on 80, 443 and 9418 when
   * unset. */
  reach?: Reach;
  port?: number;
  /** Told of what tabs ask for; nothing is recorded when unset. */
  onEvent?: (event: RelayEvent) => void;
  /** The address to listen on; loopback when unset. */
  hostname?: string;
  limits?: Partial<Limits>;
  /** Overrides for tests: resolution and connects, and a wait before
   * each Turnstile check (a challenge that takes its time). */
  resolve?: (name: string) => Promise<string[]>;
  connect?: (ip: string, port: number) => Promise<RelayConnection>;
  beforeVerify?: () => Promise<void>;
};

/** Cloudflare's published Turnstile test keys: the site key's widget
 * always passes, without a challenge, and the secret accepts its answer. */
export const TURNSTILE_TEST_SITE_KEY = "1x00000000000000000000BB";
export const TURNSTILE_TEST_SECRET = TURNSTILE_TEST_SECRETS[0];

export function startDenoRelay(options: DenoRelayOptions) {
  const turnstileSecret = options.turnstileSecret ?? "";
  if (options.humanCheck !== "none" && turnstileSecret === "") {
    throw new Error("relay not configured: no Turnstile secret");
  }
  if (options.humanCheck === "none" && turnstileSecret !== "") {
    throw new Error(
      "relay not configured: a Turnstile secret and no human check",
    );
  }
  const relay = createRelay({
    humanCheck: options.humanCheck,
    reach: options.reach,
    onEvent: options.onEvent,
    // A real secret's answers must name a site hostname and the widget's
    // action; Cloudflare's test secrets answer example.com and no action.
    verifyHuman: options.humanCheck === "none"
      ? undefined
      : async (response, address) => {
        await options.beforeVerify?.();
        return await siteverify(
          turnstileSecret,
          response,
          address,
          TURNSTILE_TEST_SECRETS.includes(turnstileSecret) ? undefined : {
            hostnames: hostnamesOf(options.allowedOrigins),
            action: TURNSTILE_ACTION,
          },
        );
      },
    secret: options.secret,
    allowedOrigins: options.allowedOrigins,
    limits: options.limits,
    resolve: options.resolve ?? DENO_PLATFORM.resolve,
    connect: options.connect ?? DENO_PLATFORM.connect,
    upgrade: DENO_PLATFORM.upgrade,
  });
  const server = Deno.serve(
    {
      port: options.port ?? 0,
      hostname: options.hostname ?? "127.0.0.1",
      onListen: () => {},
    },
    (request, info) =>
      relay.handle(
        request,
        info.remoteAddr.transport === "tcp"
          ? info.remoteAddr.hostname
          : undefined,
      ),
  );
  const addr = server.addr as Deno.NetAddr;
  return {
    url: `http://${
      addr.hostname.includes(":") ? `[${addr.hostname}]` : addr.hostname
    }:${addr.port}`,
    usage: relay.usage,
    shutdown: () => server.shutdown(),
  };
}

/** One line of JSON on stdout. A tab chose some of its text, so nothing in it
 * may move a terminal's cursor or end a line. */
function printEvent({ type, ...fields }: RelayEvent): void {
  const time = new Date().toISOString();
  const line = JSON.stringify({ time, event: type, ...fields });
  console.log(line.replace(
    /[^ -~]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  ));
}

if (import.meta.main) {
  const secret = Deno.env.get("RELAY_SECRET") ?? "";
  const origins = originsOf(Deno.env.get("RELAY_ORIGINS"));
  const turnstileSecret = Deno.env.get("TURNSTILE_SECRET") ?? "";
  const check = Deno.env.get("RELAY_HUMAN_CHECK") ?? "";
  const log = Deno.env.get("RELAY_LOG") ?? "";
  const problem = configProblem(secret, origins) ??
    (check !== "" && check !== "none"
      ? `RELAY_HUMAN_CHECK is ${check}, not "none"`
      : check === "none" && turnstileSecret !== ""
      ? "RELAY_HUMAN_CHECK=none and TURNSTILE_SECRET are both set"
      : check === "" && turnstileSecret === ""
      ? "TURNSTILE_SECRET is not set"
      : log !== "" && log !== "1"
      ? `RELAY_LOG is ${log}, not "1"`
      : undefined);
  if (problem !== undefined) {
    console.error(`${problem} (RELAY_ORIGINS is comma-separated)`);
    Deno.exit(2);
  }
  let reach: Reach;
  try {
    reach = reachOf(
      Deno.env.get("RELAY_PORTS"),
      Deno.env.get("RELAY_PRIVATE_NETS"),
    );
  } catch (error) {
    console.error(`RELAY_PORTS or RELAY_PRIVATE_NETS: ${error}`);
    Deno.exit(2);
  }
  const relay = startDenoRelay({
    secret,
    allowedOrigins: origins,
    turnstileSecret,
    humanCheck: check === "none" ? "none" : undefined,
    reach,
    onEvent: log === "1" ? printEvent : undefined,
    port: Number(Deno.args[0] ?? 8788),
    hostname: Deno.env.get("RELAY_HOSTNAME"),
  });
  console.log(
    `relay on ${relay.url}: ports ${[...reach.ports].join(", ")}${
      Deno.env.get("RELAY_PRIVATE_NETS")
        ? `, public addresses and ${Deno.env.get("RELAY_PRIVATE_NETS")}`
        : ", public addresses only"
    }${check === "none" ? ", no Turnstile check" : ""}${
      log === "1" ? ", with a log" : ""
    }`,
  );
}
