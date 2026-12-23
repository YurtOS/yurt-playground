/**
 * The self-hosted server: one origin that serves the built site
 * (`build-static.ts --server`) to those who may use it. Every request passes
 * the same checks in the same order: the `Host` it was sent to, the few
 * public routes, a session, then the route.
 */
import { createAccess, type Session } from "./access.ts";
import type { Settings } from "./config.ts";
import { ownImage } from "./image.ts";
import {
  noJupyterPage,
  signedOutPage,
  signInPage,
  signOutPage,
} from "./pages.ts";
import { JUPYTER_PREFIX } from "../src/csp.ts";
import { sha256Hex } from "../src/integrity.ts";
import { NETWORK_CONFIG_PATH } from "../src/network_config.ts";
import { handleDistRequest, isolationHeaders } from "../src/site_files.ts";

/** A sign-in form's body: a code and a path. */
const MAX_FORM_BYTES = 8 * 1024;

export async function createServer(
  settings: Settings,
  distDir: string,
  now: () => number = Date.now,
): Promise<(request: Request) => Promise<Response>> {
  const { origin } = settings;
  const headers = isolationHeaders(true);
  const access = createAccess({ origin, code: settings.code, now });
  const files = handleDistRequest(distDir, true);
  const image = settings.image === undefined
    ? undefined
    : await ownImage(settings.image, distDir, headers);
  const network = { relay: null, turnstileSiteKey: null };
  /** Every file's `ETag`: none changes while the server runs. */
  const version = `"${crypto.randomUUID()}"`;
  /** What a page reads once, when it starts: another value, and it runs on
   * old settings. */
  const settingsId = (await sha256Hex(
    new TextEncoder().encode(JSON.stringify([
      await Deno.readTextFile(`${distDir}/integrity.json`),
      await Deno.readTextFile(`${distDir}/pins.json`),
      network,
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

  const signIn = async (request: Request, url: URL, session?: Session) => {
    if (request.method === "POST") {
      if (request.headers.get("origin") !== origin.origin) {
        return text("not this server's page", 403);
      }
      const form = await formOf(request);
      if (form === undefined) return text("too long", 413);
      const to = here(form.get("return"));
      return access.isCode((form.get("code") ?? "").trim())
        ? goTo(to, access.signIn())
        : signInPage(to, true);
    }
    const to = url.searchParams.get("return");
    if (session !== undefined) return goTo(to);
    return settings.code === undefined
      ? goTo(to, access.signIn())
      : signInPage(here(to));
  };

  /** What someone with `session` gets. */
  const signedIn = async (request: Request, path: string, session: Session) => {
    if (path === "/signout") {
      if (request.method !== "POST") return signOutPage();
      return request.headers.get("origin") === origin.origin
        ? signedOutPage(access.signOut(session))
        : text("not this server's page", 403);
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

  return async (request) => {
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
    if (path === "/signin") response = await signIn(request, url, session);
    else if (session !== undefined) {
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
