/**
 * The self-hosted server: one origin that serves the built site
 * (`build-static.ts --server`) to those who may use it. Every request passes
 * the same checks in the same order: the `Host` it was sent to, the few
 * public routes, a session, then the route.
 */
import { createAccess, type Session } from "./access.ts";
import type { Settings } from "./config.ts";
import { ownImage } from "./image.ts";
import { createLog, type Log } from "./log.ts";
import { indexDates, packageFile, PACKAGES_PREFIX } from "./packages.ts";
import {
  noJupyterPage,
  signedOutPage,
  signInPage,
  signOutPage,
} from "./pages.ts";
import { DENO_PLATFORM } from "../relay/deno.ts";
import {
  createRelay,
  type RelayEvent,
  type RelayPlatform,
} from "../relay/relay.ts";
import { JUPYTER_PREFIX } from "../src/csp.ts";
import { sha256Hex } from "../src/integrity.ts";
import {
  NETWORK_CONFIG_PATH,
  type NetworkConfig,
} from "../src/network_config.ts";
import { PACKAGES_CONFIG_PATH } from "../src/package_repo.ts";
import { handleDistRequest, isolationHeaders } from "../src/site_files.ts";

/** A sign-in form's body: a code and a path. */
const MAX_FORM_BYTES = 8 * 1024;
/** The relay in all: sessions that use it, and open connections. */
const RELAY_LIMITS = { callersTotal: 1000, socketsTotal: 1000 };
const RELAY_PATHS = ["/token", "/dns", "/tcp"];
/** The relay's name for a session is no address. */
const CALLER = "session-";

export type ServerOptions = {
  log?: Log;
  /** For tests: the clock, Yurt's repository, and the relay's network. */
  now?: () => number;
  fetch?: typeof fetch;
  network?: Partial<RelayPlatform>;
};

export type Server = {
  /** The answer to a request from `address`. */
  handle(request: Request, address?: string): Promise<Response>;
  /** Close the relay's connections and finish the record. */
  stop(): void;
};

/** The server on `distDir`. */
export async function createServer(
  settings: Settings,
  distDir: string,
  { log = createLog(), now = Date.now, fetch, network: over }: ServerOptions =
    {},
): Promise<Server> {
  const { origin } = settings;
  const headers = isolationHeaders(true);
  const access = createAccess({ origin, code: settings.code, now });
  const files = handleDistRequest(distDir, true);
  const image = settings.image === undefined
    ? undefined
    : await ownImage(settings.image, distDir, headers);
  const network = networkFor(settings);
  const packages = { repoId: settings.packagesRepoId };
  const relay = settings.relay && createRelay({
    ...DENO_PLATFORM,
    secret: crypto.randomUUID() + crypto.randomUUID(),
    allowedOrigins: [origin.origin],
    // Whoever signed in is someone the operator let in.
    humanCheck: "none",
    reach: settings.relay.reach,
    limits: RELAY_LIMITS,
    onEvent: (event) => recordRelay(log, event),
    now,
    ...over,
  });
  /** Every file's `ETag`: none changes while the server runs. */
  const version = `"${crypto.randomUUID()}"`;
  /** What a page reads once, when it starts: another value, and it runs on
   * old settings. */
  const settingsId = (await sha256Hex(
    new TextEncoder().encode(JSON.stringify([
      await Deno.readTextFile(`${distDir}/integrity.json`),
      await Deno.readTextFile(`${distDir}/pins.json`),
      network,
      packages,
      image?.sha256,
    ])),
  )).slice(0, 16);

  const text = (body: string, status: number) =>
    new Response(`${body}\n`, { status, headers });
  const goTo = (path: string | null, cookie?: string) =>
    new Response(null, {
      status: 303,
      headers: {
        ...headers,
        Location: here(path),
        ...(cookie === undefined ? {} : { "Set-Cookie": cookie }),
      },
    });
  /** `path` on this server, or its home page. The whole address, because a
   * path may start with two slashes, which alone names another host. */
  const here = (path: string | null) => {
    const url = URL.canParse(path ?? "/", origin)
      ? new URL(path ?? "/", origin)
      : origin;
    return url.origin === origin.origin ? url.href : origin.href;
  };

  const start = (path: string | null, address?: string) => {
    const { id, cookie } = access.signIn();
    const fields = { session: id, address };
    if (settings.code !== undefined) log.write("sign-in", fields);
    else log.limited("sign-in", "sign-in", fields);
    return goTo(path, cookie);
  };

  const signIn = async (
    request: Request,
    url: URL,
    address?: string,
    session?: Session,
  ) => {
    if (request.method === "POST") {
      if (request.headers.get("origin") !== origin.origin) {
        return text("not this server's page", 403);
      }
      const form = await formOf(request);
      if (form === undefined) return text("too long", 413);
      const to = here(form.get("return"));
      if (access.isCode((form.get("code") ?? "").trim())) {
        return start(to, address);
      }
      log.limited("refused sign-in", "refused sign-in", { address });
      return signInPage(to, true);
    }
    const to = url.searchParams.get("return");
    if (session !== undefined) return goTo(to);
    return settings.code === undefined
      ? start(to, address)
      : signInPage(here(to));
  };

  const packageOf = async (path: string, { id }: Session) => {
    const response = await packageFile(
      settings.packages!.from,
      path,
      headers,
      fetch,
    );
    const fields = {
      session: id,
      path: path.slice(0, 512),
      status: response.status,
      size: Number(response.headers.get("content-length") ?? 0),
    };
    if (response.ok) log.write("package file", fields);
    else log.limited(id, "package file", fields);
    return response;
  };

  /** The relay's answer to `session`, which it knows by its id: whatever
   * address the request came from, the limits are the session's. */
  const relayed = (request: Request, path: string, session: Session) => {
    // A browser names the page's origin on the WebSocket, not on a fetch to
    // the page's own server.
    if (
      path !== "/tcp" && !request.headers.has("origin") &&
      request.headers.get("sec-fetch-site") === "same-origin"
    ) {
      request = new Request(request, { headers: { origin: origin.origin } });
    }
    return relay!.handle(
      request,
      `${CALLER}${session.id}`,
      () => access.deadline(session),
    );
  };

  /** What someone with `session` gets. */
  const signedIn = async (request: Request, path: string, session: Session) => {
    if (path === "/signout") {
      if (request.method !== "POST") return signOutPage();
      if (request.headers.get("origin") !== origin.origin) {
        return text("not this server's page", 403);
      }
      const cookie = access.signOut(session);
      relay?.endSession(`${CALLER}${session.id}`);
      return signedOutPage(cookie);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      const refused = text("GET only", 405);
      refused.headers.set("Allow", "GET, HEAD");
      return refused;
    }
    if (path === "/session") {
      return Response.json({ id: session.id, settings: settingsId }, {
        headers,
      });
    }
    if (path === `/${NETWORK_CONFIG_PATH}`) {
      return Response.json(network, { headers });
    }
    if (path === `/${PACKAGES_CONFIG_PATH}`) {
      return Response.json(packages, { headers });
    }
    if (settings.packages !== undefined && path.startsWith(PACKAGES_PREFIX)) {
      return await packageOf(path.slice(PACKAGES_PREFIX.length), session);
    }
    if (relay !== undefined && RELAY_PATHS.includes(path)) {
      return await relayed(request, path, session);
    }
    if (
      image !== undefined && path.startsWith(JUPYTER_PREFIX) && isVisit(request)
    ) {
      return noJupyterPage();
    }
    const response = await (image?.handle(path) ?? files(request));
    if (response.status !== 200) return response;
    if (request.headers.get("if-none-match")?.includes(version)) {
      await response.body?.cancel();
      // No other header: the browser keeps those it has, a page's own policy
      // among them.
      return new Response(null, { status: 304, headers: { ETag: version } });
    }
    response.headers.set("ETag", version);
    return response;
  };

  /** Whether `host` is the origin's, with or without its scheme's port. */
  const isOurs = (host: string) => {
    const address = `${origin.protocol}//${host}`;
    return URL.canParse(address) && new URL(address).host === origin.host;
  };

  log.write("start", {
    version: JSON.parse(await Deno.readTextFile(`${distDir}/integrity.json`))
      .commit,
    origin: origin.origin,
    access: settings.code === undefined ? "open" : "code",
    https: settings.tls !== undefined,
    image: image?.sha256,
    packages: settings.packages &&
      (settings.packages.from === undefined ? "yurt" : "mounted"),
    packagesRepoId: settings.packagesRepoId,
    relay: settings.relay && {
      allow: settings.relay.allow,
      ports: [...settings.relay.reach.ports],
      privateNets: settings.relay.privateNets,
      privateNames: settings.relay.privateNames,
    },
  });

  const stop = () => {
    relay?.stop();
    log.flush(true);
  };

  const handle: Server["handle"] = async (request, address) => {
    // Without an address: its `Host` is no host name.
    const url = URL.canParse(request.url) ? new URL(request.url) : undefined;
    if (url?.pathname === "/healthz") return text("ok", 200);
    // Another name for this address: a hostile page's, which would read this
    // server through its visitor's browser.
    if (
      url === undefined || !isOurs(url.host) ||
      !isOurs(request.headers.get("host") ?? url.host)
    ) {
      return text(`this server is ${origin.origin}`, 421);
    }
    const path = decoded(url.pathname);
    if (path === undefined) return text("not found", 404);
    // Public code, which a running sandbox loads to start a process, with or
    // without a session.
    if (path === "/worker_bootstrap.js") return await files(request);
    const session = access.session(request);
    let response: Response;
    if (path === "/signin") {
      response = await signIn(request, url, address, session);
    } else if (session !== undefined) {
      response = await signedIn(request, path, session);
    } else if (isVisit(request)) {
      const to = encodeURIComponent(url.pathname + url.search);
      response = goTo(`/signin?return=${to}`);
    } else response = text("sign in first", 401);
    // No cache between here and the browser may hand it to someone else.
    if (!response.headers.has("Cache-Control")) {
      response.headers.set("Cache-Control", "private, no-cache");
    }
    return response;
  };
  return { handle, stop };
}

/** What the page is told of the relay: that it is here, and what it lets
 * through. */
function networkFor({ origin, relay }: Settings): NetworkConfig {
  if (relay === undefined) return { relay: null, turnstileSiteKey: null };
  return {
    relay: origin.origin,
    turnstileSiteKey: null,
    humanCheck: "none",
    ports: [...relay.reach.ports],
    ...(relay.privateNets === undefined ? {} : {
      privateNets: relay.privateNets.split(",").map((net) => net.trim()),
    }),
  };
}

function recordRelay(log: Log, event: RelayEvent): void {
  const { type, client, ...fields } = event;
  const session = client.slice(CALLER.length);
  const refused = event.type === "lookup"
    ? !event.allowed
    : event.type === "connection" && event.refused;
  if (refused) log.limited(session, type, { session, ...fields });
  else log.write(type, { session, ...fields });
}

/** Write until when the index in `dir` can be used; with `ifExpired`, only
 * once it has expired. */
export async function recordIndex(
  log: Log,
  dir: string,
  ifExpired = false,
): Promise<void> {
  const { expires, refused } = await indexDates(dir);
  if (ifExpired && expires.getTime() > Date.now()) return;
  log.write("package index", { expires, refused });
}

/** `pathname` as the routes and the files are named; undefined for one that
 * spells its way around a route: `//pins.json`, or a slash as `%2F`. */
function decoded(pathname: string): string | undefined {
  if (/\/\/|%2f/i.test(pathname)) return undefined;
  try {
    return decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
}

/** Someone opening a page, not a page's own request. */
function isVisit(request: Request): boolean {
  return (request.method === "GET" || request.method === "HEAD") &&
    (request.headers.get("accept") ?? "").includes("text/html");
}

async function formOf(request: Request): Promise<URLSearchParams | undefined> {
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_FORM_BYTES) return undefined;
    body += decoder.decode(chunk, { stream: true });
  }
  return new URLSearchParams(body);
}
