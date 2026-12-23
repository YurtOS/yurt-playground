/**
 * What every server of the site shares: the headers each response carries,
 * file types, the directory rule, and the built site (`dist/`, see
 * scripts/build-static.ts) served as it is, for the desktop app
 * (src/desktop.ts) and a self-hosted server (server/).
 */
import { join } from "node:path";
import {
  contentSecurityPolicy,
  documentPolicy,
  inlineScriptHashes,
} from "./csp.ts";

export const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  // Nested module workers (guest WorkerHost) are COEP subresources.
  "Cross-Origin-Resource-Policy": "same-origin",
  // Non-document responses carry the policy too: a worker script's own CSP
  // is what governs the worker.
  "Content-Security-Policy": contentSecurityPolicy(),
  // Script in the page origin (a guest's notebook output) must not be able to
  // raise device prompts under the playground's name. Clipboard (terminal) and
  // GPU (agent) are left alone: the page uses them. Not exhaustive: it
  // covers the features that raise prompts or read sensors.
  "Permissions-Policy": [
    "camera",
    "microphone",
    "geolocation",
    "usb",
    "serial",
    "bluetooth",
    "hid",
    "payment",
    "display-capture",
    "midi",
    "accelerometer",
    "gyroscope",
    "magnetometer",
    "xr-spatial-tracking",
  ].map((feature) => `${feature}=()`).join(", "),
};

export function contentType(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js") || path.endsWith(".ts")) {
    return "text/javascript; charset=utf-8";
  }
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".wasm")) return "application/wasm";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".yurtimg")) return "application/octet-stream";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

/** Cloudflare Pages' directory rule, which both local servers follow so a
 * link works the same everywhere: `/dir` is sent to `/dir/` with the query
 * kept, and `/dir/` serves `dir/index.html`. Notebook 7 opens "New Console
 * for Notebook" at `consoles?path=…`, and the app's assets are relative, so
 * only the slash form can serve it (#73). Returns the redirect, the index
 * file to serve, or null when `resolved` is not a directory. */
export async function directoryRule(
  resolved: string,
  url: URL,
): Promise<Response | string | null> {
  const stat = await Deno.stat(resolved).catch(() => null);
  if (stat === null || !stat.isDirectory) return null;
  if (!url.pathname.endsWith("/")) {
    return new Response(null, {
      status: 308,
      headers: {
        ...ISOLATION_HEADERS,
        location: `${url.pathname}/${url.search}`,
      },
    });
  }
  return join(resolved, "index.html");
}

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
