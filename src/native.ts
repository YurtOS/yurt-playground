/**
 * The desktop app's transport: the sandbox runs on the native runtime in
 * `yurt-desktop-host` (a private sidecar the launcher spawns), and the page
 * reaches it over two WebSockets the launcher proxies on its own origin:
 * `/ws/tty` (the PTY) and `/ws/port/<n>` (bytes to a kernel port). See the
 * host's docs/desktop-host-api.md. Everything above this module — xterm,
 * the ipykernel launch through the shell, the ZMTP framing — is unchanged.
 */
import type { SandboxPortConn } from "@yurt/kernel-host-interface-js";
import {
  outputFanout,
  type PlaygroundEnv,
  type PlaygroundSession,
} from "./boot.ts";
import type { YurtTransport } from "./agent_api.ts";
import type { RawResult, Result } from "./executions.ts";
import { createSessionController } from "./session_controller.ts";
import { siteUrl } from "./site_url.ts";

/** What the launcher serves at `/desktop.json`; absent on the hosted site. */
export type DesktopInfo = {
  native: true;
  /** shell, iopub, stdin, control, hb: the ports ipykernel is launched on. */
  kernelPorts: [number, number, number, number, number];
  bootMs: number;
  /** Opens the launcher's `/api/*` (src/desktop_api.ts) to this page's
   * `window.yurt`; served to this origin only, never in a URL. Absent
   * from a launcher older than the API. */
  apiToken?: string;
  /** The bearer this tab got from the launch code (`desktopToken`): it
   * opens `/desktop.json` and the `/ws/*` sockets. Set by the page, not
   * served. */
  token: string;
};

/** Where a tab keeps the launcher's token: sessionStorage is this origin's
 * (port included) and this tab's, and outlives a reload. */
const TOKEN_KEY = "yurt-desktop-token";

/** The launcher's token for this tab. The URL the launcher opens carries a
 * one-time code in its fragment (`#code=`, never sent to a server); it is
 * dropped from the address bar at once and traded, once, for the token at
 * `/desktop/session`. A reload finds the token kept; a tab that never had
 * a code has none. */
export async function desktopToken(
  fetchSession: (path: string, init: RequestInit) => Promise<Response> = (
    path,
    init,
  ) => fetch(path, init),
): Promise<string | undefined> {
  let store: Storage | undefined;
  try {
    store = globalThis.sessionStorage;
  } catch {
    // sessionStorage refused: no token, as in a fresh tab
  }
  const hash = globalThis.location?.hash ?? "";
  const code = new URLSearchParams(hash.slice(1)).get("code");
  if (code !== null) {
    history.replaceState(
      history.state,
      "",
      location.pathname + location.search,
    );
    try {
      const response = await fetchSession(siteUrl("./desktop/session"), {
        method: "POST",
        body: code,
      });
      if (response.ok) store?.setItem(TOKEN_KEY, (await response.json()).token);
      else await response.body?.cancel();
    } catch {
      // not the desktop app, or it is gone: as if there were no code
    }
  }
  return store?.getItem(TOKEN_KEY) ?? undefined;
}

/** What a tab of the desktop app shows without the token: it was not
 * opened from the launcher (or from another tab of the app). Nothing
 * boots behind it. */
function showOpenFromLauncher(): Promise<never> {
  // A worker has no page to say it on; it waits all the same.
  if (typeof document === "undefined") return new Promise(() => {});
  document.body.replaceChildren(
    Object.assign(document.createElement("p"), {
      textContent:
        "Open the playground from the Yurt Playground app (or run yurt-playground again): this tab has no access to the sandbox.",
    }),
  );
  return new Promise(() => {});
}

/** `window.yurt`'s transport on the desktop page: the launcher's
 * `/api/*`, where the registry lives (a `curl` on the machine sees the
 * same executions). Results are JSON, text on the wire; `waitRaw`
 * encodes them, and `files` moves bytes as bytes. */
export function nativeYurtTransport(
  token: string,
  fetchApi: typeof fetch = (input, init) => fetch(input, init),
): YurtTransport {
  const call = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const response = await fetchApi(`/api${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      let message = `${init.method ?? "GET"} /api${path}: ${response.status}`;
      try {
        const body = await response.json();
        if (typeof body.error === "string") message = body.error;
      } catch {
        // not JSON: the status is the message
      }
      throw new Error(message);
    }
    return response;
  };
  const json = (path: string, init?: RequestInit) =>
    call(path, init).then((r) => r.json());
  const post = (path: string, body: unknown, method = "POST") =>
    json(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const encoder = new TextEncoder();
  const base64 = (bytes: Uint8Array) => {
    let text = "";
    for (const b of bytes) text += String.fromCharCode(b);
    return btoa(text);
  };
  return {
    async spawn(cmd, opts) {
      const { stdin, ...rest } = opts;
      const body: Record<string, unknown> = { cmd, ...rest };
      if (stdin instanceof Uint8Array) body.stdinBase64 = base64(stdin);
      else if (stdin !== undefined) body.stdin = stdin;
      return (await post("/executions", body)).id;
    },
    wait: (id) => json(`/executions/${encodeURIComponent(id)}?wait=1`),
    async waitRaw(id) {
      const result: Result = await json(
        `/executions/${encodeURIComponent(id)}?wait=1`,
      );
      return {
        ...result,
        stdout: encoder.encode(result.stdout),
        stderr: encoder.encode(result.stderr),
      } as RawResult;
    },
    async kill(id, signal) {
      await call(`/executions/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(signal === undefined ? {} : { signal }),
      });
    },
    list: () => json("/executions"),
    files: {
      async read(path) {
        const response = await call(
          `/fs/content?path=${encodeURIComponent(path)}`,
        );
        return new Uint8Array(await response.arrayBuffer());
      },
      async write(path, bytes, opts) {
        const headers: Record<string, string> = {
          "content-type": "application/octet-stream",
        };
        if (opts.mode !== undefined) {
          headers["x-yurt-mode"] = opts.mode.toString(8);
        }
        if (opts.atomic === false) headers["x-yurt-atomic"] = "0";
        await call(`/fs/content?path=${encodeURIComponent(path)}`, {
          method: "PUT",
          headers,
          body: bytes as BodyInit,
        });
      },
      list: (path) => json(`/fs/entries?path=${encodeURIComponent(path)}`),
    },
  };
}

/** The launcher's answer, or `undefined` on the hosted site. At the site's
 * root (src/site_url.ts), so the JupyterLite pages under jupyter/ ask the
 * same place; JSON only, so a host that answers every unknown path with the
 * home page and a 200 (Cloudflare Pages does) reads as "not the app"; never
 * throws. A 401 is the desktop app refusing a tab without its token:
 * `refused` says so and never settles. */
export async function desktopInfo(
  token: Promise<string | undefined> = desktopToken(),
  fetchJson: (path: string, init: RequestInit) => Promise<Response> = (
    path,
    init,
  ) => fetch(path, init),
  refused: () => Promise<never> = showOpenFromLauncher,
): Promise<DesktopInfo | undefined> {
  let response: Response;
  const bearer = await token;
  try {
    response = await fetchJson(siteUrl("./desktop.json"), {
      headers: bearer === undefined
        ? {}
        : { authorization: `Bearer ${bearer}` },
    });
  } catch {
    return undefined;
  }
  if (response.status === 401) {
    await response.body?.cancel();
    return refused();
  }
  try {
    if (!response.ok) return undefined;
    if (!(response.headers.get("content-type") ?? "").includes("json")) {
      return undefined;
    }
    const info = await response.json();
    return info?.native === true && bearer !== undefined
      ? { ...(info as DesktopInfo), token: bearer }
      : undefined;
  } catch {
    return undefined;
  }
}

function wsUrl(path: string): string {
  const url = new URL(path, self.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

/** A socket to the launcher's `/ws/*`: a browser's WebSocket sends no
 * headers of ours, so the token rides as protocol `bearer.<token>`, beside
 * `yurt`, the one the launcher answers (src/desktop_host.ts). */
function launcherSocket(path: string, token: string): WebSocket {
  return new WebSocket(wsUrl(path), ["yurt", `bearer.${token}`]);
}

function openSocket(path: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = launcherSocket(path, token);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error(`WebSocket ${path} failed to open`));
  });
}

/** A `SandboxPortConn` over `/ws/port/<port>`, dialed synchronously like the
 * in-tab one: the socket opens in the background and the first write or read
 * waits for it. Reads are served from the frames received so far, a short
 * read is success, and the host's close ends the stream with an empty read. */
function dialNativePort(port: number, token: string): SandboxPortConn {
  const ws = launcherSocket(`/ws/port/${port}`, token);
  ws.binaryType = "arraybuffer";
  const chunks: Uint8Array[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => {
      closed = true;
      notify();
      reject(new Error(`dialSandboxPort ${port}: WebSocket failed`));
    };
  });
  // A dial nobody awaits must not surface as an unhandled rejection.
  opened.catch(() => undefined);
  ws.onmessage = (event: MessageEvent) => {
    chunks.push(new Uint8Array(event.data as ArrayBuffer));
    notify();
  };
  ws.onclose = () => {
    closed = true;
    notify();
  };
  return {
    async write(bytes) {
      await opened;
      if (closed) throw new Error("dialSandboxPort: closed");
      ws.send(bytes);
    },
    async read(n) {
      await opened;
      while (chunks.length === 0 && !closed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (chunks.length === 0) return new Uint8Array();
      const head = chunks[0];
      if (head.byteLength <= n) {
        chunks.shift();
        return head;
      }
      chunks[0] = head.subarray(n);
      return head.subarray(0, n);
    },
    close() {
      closed = true;
      ws.close();
      return Promise.resolve();
    },
  };
}

/** The notebook kernel's launch on the desktop page, through the
 * launcher's `/api/*`: `spawn` starts the line as a host session of its own
 * (`POST /api/sessions`) -- not typed into the user's shell, where ipykernel
 * was job [1] and `kill %1` killed it (yurt-playground#82), and not an
 * execution, whose timeout and slot cap do not fit a process that lives as
 * long as the page -- and `readFile` reads a guest file: a stat first
 * (`/api/fs/stat`, straight from the host; a 404 is "not yet"), so the
 * connection-file poll costs no guest process until the file is there,
 * then the bytes (`/api/fs/content`, a `cat` of the user's own). A
 * restart's spawn sees the previous kernel's session out first: the stop
 * has sent SIGKILL, and the close (a join) is refused with 409 until the
 * process is gone, so it waits for `complete`, briefly. */
export function nativeLaunchHooks(
  token: string,
  fetchApi: typeof fetch = (input, init) => fetch(input, init),
  options: { pollMs?: number; closeWaitMs?: number } = {},
): {
  spawn(line: string): Promise<void>;
  readFile(path: string): Promise<Uint8Array | undefined>;
} {
  const pollMs = options.pollMs ?? 100;
  const closeWaitMs = options.closeWaitMs ?? 10_000;
  const call = (path: string, init: RequestInit = {}) =>
    fetchApi(`/api${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
    });
  const failed = async (what: string, response: Response): Promise<Error> => {
    let message = `${what}: ${response.status}`;
    try {
      const body = await response.json();
      if (typeof body.error === "string") message = `${what}: ${body.error}`;
    } catch {
      // Not JSON: the status is the message.
    }
    return new Error(message);
  };
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  /** Close the previous kernel's session once its process is gone; a
   * session the host no longer knows (404) is as closed as it gets. */
  const seeOut = async (id: string): Promise<void> => {
    const encoded = encodeURIComponent(id);
    const deadline = Date.now() + closeWaitMs;
    for (;;) {
      const status = await call(`/sessions/${encoded}`);
      if (status.status === 404) {
        await status.body?.cancel();
        return;
      }
      if (!status.ok) throw await failed("close the previous kernel", status);
      if ((await status.json()).complete === true) break;
      if (Date.now() >= deadline) {
        throw new Error(
          `close the previous kernel: still running after ${closeWaitMs} ms`,
        );
      }
      await sleep(pollMs);
    }
    const closed = await call(`/sessions/${encoded}`, { method: "DELETE" });
    if (!closed.ok && closed.status !== 404) {
      throw await failed("close the previous kernel", closed);
    }
    await closed.body?.cancel();
  };
  let previous: string | undefined;
  return {
    async spawn(line) {
      // The previous kernel's session stays remembered until it is seen
      // out: a failed close (the host slow to see a SIGKILLed kernel gone,
      // a 5xx) leaves the restart failed and the session still ours, so
      // the next restart closes it instead of starting a second kernel on
      // the same five ports.
      if (previous !== undefined) {
        await seeOut(previous);
        previous = undefined;
      }
      const response = await call("/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: line }),
      });
      if (!response.ok) throw await failed("start the kernel", response);
      previous = (await response.json()).id;
    },
    async readFile(path) {
      const encoded = encodeURIComponent(path);
      const stat = await call(`/fs/stat?path=${encoded}`);
      if (stat.status === 404) {
        await stat.body?.cancel();
        return undefined;
      }
      if (!stat.ok) throw await failed(`stat ${path}`, stat);
      await stat.body?.cancel();
      // The read is a `cat` through the launcher's execution registry: a
      // 429 while drivers hold every slot, or a 404 from a file gone
      // between the stat and the read, is "not yet", and the poll goes on.
      const response = await call(`/fs/content?path=${encoded}`);
      if (response.status === 404 || response.status === 429) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) throw await failed(`read ${path}`, response);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

export async function bootNativePlayground(
  env: PlaygroundEnv,
  /** The launcher's token, which opens its `/ws/*` (`desktopToken`). */
  token: string,
  /** The launcher's `/api/*` token, when it has the session routes: the
   * kernel then starts as a process of its own. Without it the launch is
   * typed at the prompt, as on a launcher older than the API. */
  api?: { token: string },
): Promise<PlaygroundSession> {
  env.show("connecting to the sandbox");
  const ws = await openSocket("/ws/tty", token);
  const encoder = new TextEncoder();
  const output = outputFanout(env.term);
  ws.onmessage = (event: MessageEvent) => {
    output.push(new Uint8Array(event.data as ArrayBuffer));
  };
  const resize = (rows: number, cols: number) =>
    ws.send(JSON.stringify({ resize: { rows, cols } }));
  resize(env.term.rows, env.term.cols);
  const terminal = {
    write(bytes: Uint8Array) {
      ws.send(bytes);
      return Promise.resolve();
    },
    close() {
      ws.close();
    },
  };
  const controller = createSessionController({ pty: terminal });
  env.term.onData((data) => {
    if (controller.state !== "ready") return;
    void controller.current.pty.write(encoder.encode(data));
  });
  env.term.onResize(({ rows, cols }) => resize(rows, cols));
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller.current.pty.close();
  };
  ws.onclose = () => {
    if (!stopped) env.show("the sandbox went away");
    stop();
  };
  env.show("");
  const hooks = api === undefined ? undefined : nativeLaunchHooks(api.token);
  return {
    stop,
    controller,
    terminal,
    ...(hooks === undefined
      ? {}
      : { spawn: hooks.spawn, readFile: hooks.readFile }),
    dialSandboxPort: (port) => dialNativePort(port, token),
    onOutput: output.onOutput,
    hushOutput: output.hushOutput,
  };
}
