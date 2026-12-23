/**
 * Content Security Policy for the playground pages.
 *
 * The guest has no network; this is what keeps the *page* honest about it.
 * Every request the browser makes from a playground page must stay on the
 * site's own origin (`connect-src 'self'`), so notebook markdown, rich HTML
 * output or a broken frontend cannot phone out. Two exceptions. Outside
 * JupyterLite only: the local agent's weights (#140) download from Hugging
 * Face ({@link MODEL_ORIGINS}); gigabytes do not fit the site's host. On
 * every page: the packages the sandbox installs come from the one
 * repository path YurtOS/yurt-packages ({@link PACKAGE_SOURCES},
 * src/packages.ts) -- on the slim image the Notebook and Lab pages install
 * Python from there before their kernel starts, and the terminal's own
 * `pkg` fetches through the page's relay (src/pkg_relay.ts). Outside JupyterLite only:
 * uploaded sandbox snapshots (`?snapshot=<id>`) come from the one
 * repository path YurtOS/yurt-playground ({@link SNAPSHOT_SOURCE}), once
 * the GitHub API's list of its snapshot refs ({@link SNAPSHOT_REFS_API})
 * says the repository published them (src/snapshot_source.ts). On the
 * deployed site only, once its token is set: the Cloudflare Web Analytics
 * beacon's script and report endpoint (src/web_analytics.ts). On every
 * page, once src/network_config.ts names one: the network relay, which the
 * sandbox's connections go through when its user turns the network on,
 * and Turnstile's script and frame, which a token needs. That is no way
 * out for notebook output: no output runs script in the page (HTML renders
 * in a sandboxed frame without scripts, JavaScript output is off), and a
 * token grants only the relay's public ports, never the host. Scripts come from the origin
 * plus the inline bootstraps JupyterLite emits in its index pages, allowed
 * by hash; the WebAssembly kernel needs `'wasm-unsafe-eval'`. Styles allow
 * inline because JupyterLab sets them everywhere.
 *
 * The page a self-hosted server serves has none of these exceptions: its own
 * origin only (`server`).
 */

import {
  IMAGE_CHUNKS_CACHE_CONTROL,
  IMAGE_CHUNKS_DIR,
  SERVED_INDEX_NAME,
} from "./image_chunk_paths.ts";
import { PACKAGE_SOURCES } from "./packages.ts";
import { SNAPSHOT_REFS_API, SNAPSHOT_SOURCE } from "./snapshot_source.ts";
import { BEACON_REPORT_ORIGIN, BEACON_SCRIPT_ORIGIN } from "./web_analytics.ts";
import {
  CONFIGURED_NETWORK,
  type Network,
  relaySources,
  TURNSTILE_ORIGIN,
} from "./network_config.ts";

const INLINE_SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;

/** Inline script bodies a browser would execute (not JSON data blocks). */
export function inlineScripts(html: string): string[] {
  const bodies: string[] = [];
  for (const match of html.matchAll(INLINE_SCRIPT)) {
    const [, attrs, body] = match;
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
    if (
      type !== undefined && type !== "module" &&
      !/^(text|application)\/(javascript|ecmascript)$/i.test(type)
    ) {
      continue;
    }
    bodies.push(body);
  }
  return bodies;
}

/** `'sha256-…'` sources for a page's inline scripts, in document order. */
export async function inlineScriptHashes(html: string): Promise<string[]> {
  const hashes: string[] = [];
  for (const body of inlineScripts(html)) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(body),
    );
    hashes.push(
      `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`,
    );
  }
  return hashes;
}

/** Where the agent's model weights come from (src/llm_models.ts):
 * `huggingface.co` answers with a redirect to its CDN under `hf.co`, and a
 * CSP checks every hop. */
export const MODEL_ORIGINS = ["https://huggingface.co", "https://*.hf.co"];

export type CspOptions = {
  /** `'sha256-…'` sources for the document's inline scripts. */
  scriptHashes?: string[];
  /**
   * JupyterLab compiles its settings schemas with ajv, which builds
   * validators with `new Function`; only the JupyterLite pages get this.
   */
  allowEval?: boolean;
  /** No model, downloaded or local, and no uploaded snapshot: `connect-src` is the
   * origin, the packages repository's path and the network relay only. */
  sameOriginOnly?: boolean;
  /** The page a self-hosted server serves (`build-static.ts --server`): the
   * page's own origin only, for everything. Its packages and its relay are
   * there too. */
  server?: boolean;
  /** The deployed site's Cloudflare Web Analytics beacon
   * (src/web_analytics.ts): its script and its report endpoint. */
  webAnalytics?: boolean;
  /** The network relay's origin; the configured one when unset, none when
   * null. */
  networkRelay?: string | null;
  /** Whether that relay asks for a Turnstile answer: the configured one's
   * setting when the relay is, yes for a relay named here. */
  turnstile?: boolean;
  /** The configured network, for tests: {@link CONFIGURED_NETWORK} when
   * unset. */
  configured?: Network | null;
};

export function contentSecurityPolicy(asked: CspOptions = {}): string {
  const options: CspOptions = asked.server
    ? {
      ...asked,
      sameOriginOnly: true,
      webAnalytics: false,
      networkRelay: null,
    }
    : asked;
  const script = [
    "'self'",
    "'wasm-unsafe-eval'",
    ...(options.allowEval ? ["'unsafe-eval'"] : []),
    ...(options.webAnalytics ? [BEACON_SCRIPT_ORIGIN] : []),
    // The relay's Turnstile check (src/network_toggle.ts).
    ...(turnstileFor(options) ? [TURNSTILE_ORIGIN] : []),
    ...(options.scriptHashes ?? []),
  ].join(" ");
  const relay = relayFor(options);
  const turnstile = turnstileFor(options);
  return [
    "default-src 'self'",
    `script-src ${script}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    [
      "connect-src 'self'",
      ...(options.sameOriginOnly ? [] : MODEL_ORIGINS),
      // The agent's remote models (src/openrouter.ts).
      ...(options.sameOriginOnly ? [] : ["https://openrouter.ai"]),
      ...(options.server ? [] : PACKAGE_SOURCES),
      ...(options.sameOriginOnly ? [] : [SNAPSHOT_SOURCE, SNAPSHOT_REFS_API]),
      ...(options.webAnalytics ? [BEACON_REPORT_ORIGIN] : []),
      ...(relay === undefined ? [] : relaySources(relay)),
      // Turnstile's script, when a service worker fetches it for the page
      // (JupyterLite's does: its own fetch answers to this directive).
      ...(turnstile ? [TURNSTILE_ORIGIN] : []),
    ].join(" "),
    "worker-src 'self'",
    // Turnstile's challenge frame, with a relay; nothing else frames.
    turnstile ? `frame-src ${TURNSTILE_ORIGIN}` : "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** The relay the policy admits: the configured one, unless null. */
function relayFor(options: CspOptions): string | undefined {
  if (options.networkRelay === null) return undefined;
  return options.networkRelay ?? configuredFor(options)?.relay;
}

function configuredFor(options: CspOptions): Network | undefined {
  return options.configured === undefined
    ? CONFIGURED_NETWORK
    : options.configured ?? undefined;
}

/** Whether the policy admits Turnstile: only with a relay that asks for
 * its answer. */
function turnstileFor(options: CspOptions): boolean {
  if (relayFor(options) === undefined) return false;
  return options.turnstile ??
    (options.networkRelay === undefined
      ? configuredFor(options)?.siteKey !== undefined
      : true);
}

/** `policy` (one CSP header value) with `relay` and Turnstile admitted, as
 * {@link contentSecurityPolicy} admits a configured one, for a server that
 * runs one of its own (tests/network_e2e.ts). */
export function withRelay(policy: string, relay: string): string {
  return policy.split("; ").map((part) =>
    part.startsWith("connect-src ")
      ? [part, ...relaySources(relay)].join(" ")
      : part.startsWith("script-src ")
      ? `${part} ${TURNSTILE_ORIGIN}`
      : part === "frame-src 'none'"
      ? `frame-src ${TURNSTILE_ORIGIN}`
      : part
  ).join("; ");
}

/** The sources of directive `name` in `policy` (one CSP header value). */
export function cspSources(policy: string, name: string): string[] {
  const found = policy.split(";").map((part) => part.trim().split(/\s+/))
    .find(([directive]) => directive === name);
  if (found === undefined) throw new Error(`no ${name} in ${policy}`);
  return found.slice(1);
}

/** The path prefix whose documents get the JupyterLab allowances. */
export const JUPYTER_PREFIX = "/jupyter/";

/** The policy for a document served at `pathname` with the given inline hashes. */
export function documentPolicy(
  pathname: string,
  scriptHashes: string[],
  server = false,
): string {
  const jupyter = pathname.startsWith(JUPYTER_PREFIX);
  return contentSecurityPolicy({
    scriptHashes,
    allowEval: jupyter,
    sameOriginOnly: jupyter,
    server,
  });
}

/**
 * Cloudflare Pages `_headers`: a site-wide isolation + strict CSP rule, and a
 * JupyterLite rule that detaches the strict policy before adding its own
 * (Pages joins repeated headers with a comma, which would stack both
 * policies and keep the eval refusal). `webAnalytics` admits the beacon
 * in the site rule only; the JupyterLite pages do not carry it.
 */
export function headersFile(
  isolation: Record<string, string>,
  siteScriptHashes: string[],
  jupyterScriptHashes: string[],
  webAnalytics = false,
  server = false,
): string {
  const lines = ["/*"];
  for (const [name, value] of Object.entries(isolation)) {
    lines.push(`  ${name}: ${value}`);
  }
  lines.push(
    `  Content-Security-Policy: ${
      contentSecurityPolicy({
        scriptHashes: siteScriptHashes,
        webAnalytics,
        server,
      })
    }`,
  );
  lines.push(`${JUPYTER_PREFIX}*`);
  lines.push("  ! Content-Security-Policy");
  lines.push(
    `  Content-Security-Policy: ${
      contentSecurityPolicy({
        scriptHashes: jupyterScriptHashes,
        allowEval: true,
        sameOriginOnly: true,
        server,
      })
    }`,
  );
  // The chunked slim images (src/image_chunks.ts): every file is named by
  // its content, so it never changes under its name. The page's
  // `chunk-index` and the chunks, by path; one splat a rule (Pages'
  // `_headers`): the pin is a placeholder. A missing file's 404 does not
  // keep these: Pages' asset server (@cloudflare/pages-shared
  // asset-server/handler.ts, as wrangler 4.135.0 runs it) attaches the
  // rules and then replaces any Cache-Control on a 404 with `no-store`, so
  // a missing chunk is never cached (yurtos-kernel#5615 PR 5). The native
  // hosts' `index` gets no rule: for a pin the site does not serve, Pages
  // answers `.../index` with a 308 to the directory, and that redirect
  // would carry the rule's year-long caching. Native hosts keep what they
  // fetch themselves.
  lines.push(`/${IMAGE_CHUNKS_DIR}/:pin/${SERVED_INDEX_NAME}`);
  lines.push(`  Cache-Control: ${IMAGE_CHUNKS_CACHE_CONTROL}`);
  lines.push(`/${IMAGE_CHUNKS_DIR}/:pin/chunks/*`);
  lines.push(`  Cache-Control: ${IMAGE_CHUNKS_CACHE_CONTROL}`);
  return lines.join("\n") + "\n";
}
