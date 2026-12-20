/**
 * The desktop playground: the deployed site (`dist/`, see
 * scripts/build-static.ts) served from a local port with the same isolation
 * headers Cloudflare Pages applies from `_headers`, plus the native sandbox
 * behind `/desktop.json` and `/ws/*` when the bundle carries a runtime.
 *
 * Unlike the dev server (src/serve.ts) this serves the built tree as-is: the
 * image is already in parts, integrity.json is already written, nothing is
 * computed from public/ or artifacts/.
 */
import { join } from "node:path";
import pins from "../artifacts/pins.json" with { type: "json" };
import { documentPolicy, inlineScriptHashes } from "./csp.ts";
import { createDesktopApi, hostClient, sameToken } from "./desktop_api.ts";
import { type DesktopHost, proxyWebSocket } from "./desktop_host.ts";
import { contentType, directoryRule, ISOLATION_HEADERS } from "./serve.ts";

function notFound(): Response {
  return new Response("not found", {
    status: 404,
    headers: ISOLATION_HEADERS,
  });
}

/** `pathname` as a file under `distDir`, or null when it would leave it. */
export function resolveDistPath(
  distDir: string,
  pathname: string,
): string | null {
  const relative = (pathname === "/" ? "index.html" : pathname).replace(
    /^\/+/,
    "",
  );
  if (
    relative.includes("\0") || relative.includes("\\") ||
    relative.split("/").includes("..")
  ) {
    return null;
  }
  const resolved = join(distDir, relative);
  if (resolved !== distDir && !resolved.startsWith(`${distDir}/`)) {
    return null;
  }
  return resolved;
}

/** A request handler serving the built site under `distDir`. */
export function handleDistRequest(
  distDir: string,
): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return notFound();
    }
    let filePath = resolveDistPath(distDir, pathname);
    if (filePath === null) return notFound();
    const directory = await directoryRule(filePath, url);
    if (directory instanceof Response) return directory;
    if (directory !== null) filePath = directory;
    let file: Deno.FsFile;
    try {
      file = await Deno.open(filePath);
    } catch {
      return notFound();
    }
    if (!(await file.stat()).isFile) {
      file.close();
      return notFound();
    }
    // The document's policy keys on the path served (`/jupyter/…` may eval).
    const path = directory !== null
      ? `${pathname}index.html`
      : pathname === "/"
      ? "/index.html"
      : pathname;
    const headers: Record<string, string> = {
      ...ISOLATION_HEADERS,
      "content-type": contentType(path),
    };
    if (path.endsWith(".html")) {
      // Same rule as the dev server and `_headers`: a document allows its own
      // inline scripts by hash, and JupyterLite's documents may eval.
      const html = await new Response(file.readable).text();
      headers["Content-Security-Policy"] = documentPolicy(
        path,
        await inlineScriptHashes(html),
      );
      return new Response(html, { headers });
    }
    return new Response(file.readable, { headers });
  };
}

/** What `yurt-playground` takes on its command line. */
export type LauncherArgs = {
  help: boolean;
  version: boolean;
  /** 0: a free port, printed in the URL. */
  port: number;
  /** Hand the URL to the default browser (a terminal only). */
  open: boolean;
};

export const LAUNCHER_USAGE =
  `usage: yurt-playground [--port N] [--no-open] [--version]

Boot the sandbox natively and serve the playground on a loopback port.
  --port N    listen on 127.0.0.1:N instead of a free port
  --no-open   print the URL but do not open a browser
  --version   the release this is, and the kernel, image and host it pins
  -h, --help  this text

A program on this machine drives the sandbox through <url>/api/* with the
bearer token the launcher prints; the token and URL are also written to
~/.yurt/playground.json (mode 0600) for the launcher's lifetime. While one
boots or runs, a second launch says so, with its URL once there is one
(and opens it), instead of booting another. The page's
window.yurt is the same API from the browser. See the README, "Driving the
sandbox from a program".`;

/** The launcher's command line, or an Error naming the argument. Small
 * enough to parse by hand: four flags, and a flag nobody knows is an
 * error rather than a boot (yurt-playground#90). */
export function parseLauncherArgs(argv: string[]): LauncherArgs {
  const args: LauncherArgs = {
    help: false,
    version: false,
    port: 0,
    open: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (flag: string): string => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (arg === "-h" || arg === "--help") args.help = true;
    else if (arg === "--version") args.version = true;
    else if (arg === "--no-open") args.open = false;
    else if (arg === "--port" || arg.startsWith("--port=")) {
      const text = value("--port");
      const port = Number(text);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`--port ${text}: want a port number`);
      }
      args.port = port;
    } else throw new Error(`unknown argument ${arg}\n${LAUNCHER_USAGE}`);
  }
  return args;
}

/** What `~/.yurt/playground.json` holds: `{pid}` while a launcher boots
 * its sandbox, then `url` and `apiToken` once it serves. */
export type LauncherState = {
  pid: number;
  url?: string;
  apiToken?: string;
};

/** Serialize state-file inspection/removal with claims. This lock is held
 * only for one operation; a separate lock identifies the launcher across
 * the atomic rename from booting to serving. */
async function withLauncherStateLock<T>(
  stateFile: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lockFile = await Deno.open(`${stateFile}.lock`, {
    create: true,
    read: true,
    write: true,
    mode: 0o600,
  });
  try {
    await lockFile.lock(true);
    return await operation();
  } finally {
    lockFile.unlockSync();
    lockFile.close();
  }
}

/** Write `state` to a file of its own beside `stateFile`, whole, so a
 * reader never sees it half written. */
async function stagedState(
  stateFile: string,
  state: LauncherState,
): Promise<string> {
  const staged = `${stateFile}.${Deno.pid}.tmp`;
  await Deno.writeTextFile(staged, JSON.stringify(state) + "\n", {
    mode: 0o600,
  });
  return staged;
}

/** Create `stateFile` holding `state`, only if there is none: the claim
 * two launches race for. A hard link appears whole or not at all, where an
 * exclusive create is seen empty until its write lands (and a launch that
 * read it then took it for garbage). Null if another launch holds it.
 *
 * A separate stable file carries the exclusive claim lock (flock), so the
 * lock survives replacing this record with its serving URL. The kernel
 * drops it when the returned file closes, which it does when this process
 * ends however it ends, SIGKILL included; a child does not inherit it (Deno
 * opens files close-on-exec). Keep the file open while the claim should
 * hold. */
export async function claimLauncherState(
  stateFile: string,
  state: LauncherState,
): Promise<Deno.FsFile | null> {
  return await withLauncherStateLock(
    stateFile,
    () => claimLauncherStateUnlocked(stateFile, state),
  );
}

async function claimLauncherStateUnlocked(
  stateFile: string,
  state: LauncherState,
): Promise<Deno.FsFile | null> {
  const claim = await Deno.open(`${stateFile}.claim`, {
    create: true,
    read: true,
    write: true,
    mode: 0o600,
  });
  if (!claim.tryLockSync(true)) {
    claim.close();
    return null;
  }
  try {
    const staged = await stagedState(stateFile, state);
    try {
      await Deno.link(staged, stateFile);
    } finally {
      await Deno.remove(staged).catch(() => undefined);
    }
    return claim;
  } catch (error) {
    claim.close();
    if (error instanceof Deno.errors.AlreadyExists) return null;
    throw error;
  }
}

/** Whether the live launcher still holds the stable claim lock. */
async function launcherClaimHeld(stateFile: string): Promise<boolean> {
  let claim: Deno.FsFile;
  try {
    claim = await Deno.open(`${stateFile}.claim`, { read: true, write: true });
  } catch {
    return false;
  }
  try {
    return claimHeld(claim);
  } finally {
    claim.close();
  }
}

/** Replace `stateFile` with `state` in one step (a rename). */
export async function writeLauncherState(
  stateFile: string,
  state: LauncherState,
): Promise<void> {
  const staged = await stagedState(stateFile, state);
  try {
    await Deno.rename(staged, stateFile);
  } catch (error) {
    await Deno.remove(staged).catch(() => undefined);
    throw error;
  }
}

/** Remove `stateFile` if it still holds `text`, the record judged stale.
 * Two launches that both read one stale record both come here: the second
 * must not remove the claim the first made in its place. The file is moved
 * aside first, so what is checked is what was taken; a newer claim taken
 * by mistake goes back. */
async function removeStale(stateFile: string, text: string): Promise<void> {
  const aside = `${stateFile}.${Deno.pid}.stale`;
  try {
    await Deno.rename(stateFile, aside);
  } catch {
    return; // already gone
  }
  if ((await Deno.readTextFile(aside).catch(() => text)) !== text) {
    await Deno.link(aside, stateFile).catch(() => undefined);
  }
  await Deno.remove(aside).catch(() => undefined);
}

/** The whole of `file`, from where it is. */
async function readAllText(file: Deno.FsFile): Promise<string> {
  const chunks: Uint8Array[] = [];
  for (;;) {
    const chunk = new Uint8Array(4096);
    const n = await file.read(chunk);
    if (n === null) break;
    chunks.push(chunk.subarray(0, n));
  }
  const whole = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    whole.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(whole);
}

/** Whether the launcher that claimed the file open as `file` still runs:
 * its stable claim lock (see `claimLauncherState`) is still held. A shared
 * lock conflicts only with that one, so two launches checking at once do
 * not take each other for the claim. */
function claimHeld(file: Deno.FsFile): boolean {
  if (!file.tryLockSync(false)) return true;
  file.unlockSync();
  return false;
}

/** The launcher `stateFile` names, if it still boots or serves. A file
 * left by one that could not clean up (SIGKILL, a crash) is removed. A
 * live pid proves nothing (pids are reused), so a booting record must
 * still be locked by its claim, and a recorded URL must answer as a
 * launcher does. */
export async function runningLauncher(
  stateFile: string,
): Promise<LauncherState | null> {
  try {
    return await withLauncherStateLock(
      stateFile,
      () => runningLauncherUnlocked(stateFile),
    );
  } catch (error) {
    // Before the first launch, the state directory may not exist yet.
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.PermissionDenied
    ) return null;
    throw error;
  }
}

async function runningLauncherUnlocked(
  stateFile: string,
): Promise<LauncherState | null> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(stateFile, { read: true });
  } catch {
    // None, or one this user cannot read (the launcher's claim then
    // fails, naming it).
    return null;
  }
  // Read the record through one descriptor; the separate claim lock below
  // remains stable if a rename puts another state record at this path.
  let text: string;
  let held: boolean;
  try {
    text = await readAllText(file);
    held = await launcherClaimHeld(stateFile);
  } finally {
    file.close();
  }
  let state: LauncherState;
  try {
    state = JSON.parse(text);
  } catch {
    await removeStale(stateFile, text);
    return null;
  }
  if (state.url === undefined) {
    if (held) return state;
    await removeStale(stateFile, text);
    return null;
  }
  // This URL may be slow to answer while its launcher still owns the stable
  // claim. Do not discard that live record based on a health-probe timeout.
  if (held) return state;
  try {
    const response = await fetch(new URL("desktop.json", state.url), {
      headers: { authorization: `Bearer ${state.apiToken ?? ""}` },
      signal: AbortSignal.timeout(2000),
    });
    if (response.ok && (await response.json()).native === true) return state;
    await response.body?.cancel();
  } catch {
    // nothing listens there any more
  }
  await removeStale(stateFile, text);
  return null;
}

/** Remove `stateFile` if the launcher with `pid` wrote it. Synchronous:
 * it runs from the launcher's `unload`, as the process exits. */
export function removeLauncherState(stateFile: string, pid: number): void {
  try {
    if (JSON.parse(Deno.readTextFileSync(stateFile)).pid === pid) {
      Deno.removeSync(stateFile);
    }
  } catch {
    // no file, or not ours
  }
}

/** What `--version` prints: the release train the app was built for (its
 * release is `desktop-<train>`) and the releases it carries. pins.json is
 * compiled into the binary, so this is what shipped. */
export function launcherVersion(): string {
  return `yurt-playground ${pins.train}\n` +
    `kernel ${pins.kernelWasm.release}, image ${pins.image.release}, ` +
    `desktop host ${pins.desktopHost.release}`;
}

/** A token for this launch's `/api/*`: 128 random bits, hex. */
export function freshApiToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The `Host` values the launcher answers to on `port`: `127.0.0.1` and
 * `localhost`, and bare too on port 80, which a browser leaves out. */
export function allowedHostsFor(port: number): Set<string> {
  const hosts = new Set<string>();
  for (const name of ["127.0.0.1", "localhost"]) {
    hosts.add(`${name}:${port}`);
    if (port === 80) hosts.add(name);
  }
  return hosts;
}

/** The authority of a request URL; "" when it does not parse. */
function authorityOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** The `Origin` values that are the launcher's own page: `http://127.0.0.1` and
 * `http://localhost` on `port` (a browser leaves a default port 80 out). */
export function allowedOriginsFor(port: number): Set<string> {
  const origins = new Set<string>();
  for (const name of ["127.0.0.1", "localhost"]) {
    origins.add(port === 80 ? `http://${name}` : `http://${name}:${port}`);
  }
  return origins;
}

/** The launcher's one trust boundary: the `Host` and `Origin` values it
 * answers to. Both are the launcher's own names on the port it bound, fixed
 * once bound -- never derived from the request, so a request cannot vouch for
 * itself. The server and the `/api` routes both ask this and nothing else. */
export function createLauncherBoundary(): {
  bind(port: number): void;
  /** The request's `Host` header and its request-line authority are both ours. */
  hostAllowed(req: Request): boolean;
  /** `origin` is one of the launcher's own origins. */
  originAllowed(origin: string): boolean;
} {
  let hosts = new Set<string>();
  let origins = new Set<string>();
  return {
    bind(port) {
      hosts = allowedHostsFor(port);
      origins = allowedOriginsFor(port);
    },
    hostAllowed: (req) =>
      hosts.has((req.headers.get("host") ?? "").toLowerCase()) &&
      hosts.has(authorityOf(req.url)),
    originAllowed: (origin) => origins.has(origin),
  };
}

/** How long a launch code opens the page: long enough for a browser to
 * start, short enough that a copy of the URL (the opener's command line,
 * the browser's history) is dead by the time anyone reads it. */
export const LAUNCH_CODE_MS = 2 * 60_000;

/** The page URL the launcher prints and opens: the server's `url` with a
 * fresh one-time code in the fragment, which no browser sends to a server.
 * The page trades the code for the token once (`/desktop/session`). */
export async function launcherPageUrl(
  url: string,
  apiToken: string,
): Promise<string> {
  const response = await fetch(new URL("desktop/code", url), {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}` },
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`desktop/code: ${response.status}`);
  }
  const { code } = await response.json();
  return `${url}#code=${code}`;
}

/** The token a request presents: an `Authorization: Bearer` header, or for
 * a browser's WebSocket (which cannot set headers) a `bearer.<token>` entry
 * in `Sec-WebSocket-Protocol`. */
function presentedToken(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  for (
    const entry of (req.headers.get("sec-websocket-protocol") ?? "").split(",")
  ) {
    const value = entry.trim();
    if (value.startsWith("bearer.")) return value.slice(7);
  }
  return "";
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      ...ISOLATION_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/** The refusal for a request whose Host is not ours. Under `/api` it is the
 * API's `{error, code}` JSON, like every other API refusal. */
function refuseHost(req: Request): Response {
  let path = "";
  try {
    path = new URL(req.url).pathname;
  } catch {
    // An unparsable URL is not under /api.
  }
  if (path === "/api" || path.startsWith("/api/")) {
    return new Response(
      JSON.stringify({ error: "not this host", code: "Forbidden" }),
      {
        status: 403,
        headers: {
          ...ISOLATION_HEADERS,
          "content-type": "application/json; charset=utf-8",
        },
      },
    );
  }
  return new Response("not this host", {
    status: 403,
    headers: ISOLATION_HEADERS,
  });
}

/** Serve `distDir` on a loopback port (a free one unless `port` says).
 * With a native host, the page learns so from `/desktop.json` and its
 * `/ws/*` sockets are relayed to it (src/desktop_host.ts), and `/api/*`
 * runs commands and moves files for a driver (src/desktop_api.ts) --
 * behind `apiToken`, which `/desktop.json` hands the page. Every request must
 * carry a `Host` of `127.0.0.1` or `localhost` on the bound port (DNS rebinding;
 * see `allowedHostsFor`), else 403. With a native host, `/desktop.json` and
 * `/ws/*` also need the token as a bearer, else 401; the page gets it by
 * trading the one-time code in `launcherPageUrl` at `/desktop/session`. The
 * page's files are the public site's and need nothing. */
export function startDesktopServer(
  distDir: string,
  host?: DesktopHost,
  options: { port?: number; apiToken?: string } = {},
): { url: string; shutdown: () => Promise<void> } {
  const files = handleDistRequest(distDir);
  const apiToken = options.apiToken ?? freshApiToken();
  const boundary = createLauncherBoundary();
  let api: ReturnType<typeof createDesktopApi> | undefined;
  // Launch codes not yet used, and when each stops working.
  const codes = new Map<string, number>();
  const route = host === undefined ? files : (req: Request) => {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/api" || path.startsWith("/api/")) {
      api ??= createDesktopApi({
        host: hostClient(host.request),
        token: apiToken,
        bootMs: host.bootMs,
        available: host.sessions,
        ownOrigin: boundary.originAllowed,
      });
      return api.handle(req) ?? files(req);
    }
    // Browsers apply no same-origin policy to WebSocket connects, so a page
    // from anywhere could otherwise open a shell here; only the launcher's
    // own origins (fixed at bind, not read from the request) may reach the
    // sandbox.
    const origin = req.headers.get("origin");
    if (
      (path === "/desktop.json" || path.startsWith("/ws/") ||
        path.startsWith("/desktop/")) &&
      origin !== null && !boundary.originAllowed(origin)
    ) {
      return Promise.resolve(
        new Response("not this page", {
          status: 403,
          headers: ISOLATION_HEADERS,
        }),
      );
    }
    // The page's own files are the public site's: no secret, no auth. The
    // token, and the sandbox behind it, are the launcher's page's alone. A
    // program on the machine sends no Origin, so the check above cannot tell
    // it from the page; holding the token can. The page gets it once, for
    // the one-time code the launcher put in the URL it opened.
    if (path === "/desktop/session" && req.method === "POST") {
      // A code is 32 characters; no one gets to send more without a token.
      if (Number(req.headers.get("content-length") ?? Infinity) > 64) {
        return Promise.resolve(jsonResponse({ error: "not a code" }, 400));
      }
      return req.text().then((code) => {
        const expires = codes.get(code);
        codes.delete(code);
        return expires !== undefined && Date.now() < expires
          ? jsonResponse({ token: apiToken })
          : jsonResponse({ error: "this launch code is used or expired" }, 401);
      });
    }
    const guarded = path === "/desktop.json" || path.startsWith("/ws/") ||
      path.startsWith("/desktop/");
    if (guarded && !sameToken(presentedToken(req), apiToken)) {
      return Promise.resolve(
        jsonResponse(
          { error: "open the playground from yurt-playground" },
          401,
        ),
      );
    }
    // A launch (the launcher itself, or a second one) asks for a code.
    if (path === "/desktop/code" && req.method === "POST") {
      const now = Date.now();
      for (const [old, expires] of codes) {
        if (expires <= now) codes.delete(old);
      }
      const code = freshApiToken();
      codes.set(code, now + LAUNCH_CODE_MS);
      return Promise.resolve(jsonResponse({ code }));
    }
    if (path === "/desktop.json") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            native: true,
            kernelPorts: host.kernelPorts,
            bootMs: host.bootMs,
            // The page's window.yurt goes through /api/*; a host without
            // the routes leaves the page with no token and the notice.
            ...(host.sessions ? { apiToken } : {}),
          }),
          {
            headers: {
              ...ISOLATION_HEADERS,
              "content-type": "application/json; charset=utf-8",
            },
          },
        ),
      );
    }
    if (path.startsWith("/ws/")) {
      return Promise.resolve(proxyWebSocket(req, host));
    }
    return files(req);
  };
  // Every request passes here first. A page that DNS-rebinds its own name to
  // 127.0.0.1 is same-origin with itself, so the Origin check cannot see it;
  // its Host is the attacker's name. Only `127.0.0.1` and `localhost` on the
  // bound port are served (not `[::1]`, a proxy's name or a forwarded port).
  // Both the header and the request line's authority must pass. The port is
  // known once bound, and the first request comes after.
  const handle = (req: Request) =>
    boundary.hostAllowed(req) ? route(req) : Promise.resolve(refuseHost(req));
  const server = Deno.serve(
    { port: options.port ?? 0, hostname: "127.0.0.1", onListen: () => {} },
    handle,
  );
  const addr = server.addr;
  if (!("port" in addr)) {
    throw new Error("desktop server did not bind a TCP port");
  }
  boundary.bind(addr.port);

  return {
    url: `http://127.0.0.1:${addr.port}/`,
    shutdown: () => server.shutdown(),
  };
}
