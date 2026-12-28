/**
 * Where the page fetches packages from: YurtOS/yurt-packages, unless the
 * build or the local server is run with `PLAYGROUND_PACKAGE_REPO_URL`
 * (docs/SELF_HOSTED_PACKAGES.md). The URL only says where the bytes are. What the
 * sandbox trusts is the image's own: its `pkg` verifies every index and
 * archive against the signing identity of the image's trusted-repos.toml
 * entry for this URL (src/packages.ts `browserTrustedRepos`; on a server's
 * page, for the id the server names, `packageRepoId`), so a page
 * pointed at another repository installs nothing the image does not trust.
 *
 * The browser has no environment: the build compiles the configured URL
 * into the bundles (src/package_repo_url.ts, scripts/serve.ts
 * `packageRepoImports`), and the policy (src/csp.ts) admits it.
 */
import { denoEnv } from "./network_config.ts";
import { siteUrl } from "./site_url.ts";

/** GitHub's raw file host, which answers with
 * `Access-Control-Allow-Origin: *`. */
export const DEFAULT_PACKAGE_REPO_URL =
  "https://raw.githubusercontent.com/YurtOS/yurt-packages/main/";

/** A copy of that repository which the page asks first for archives, and for
 * the rest when GitHub fails (src/package_fetch.ts): the bucket that YurtOS/yurt-packages' mirror.yml
 * fills. An https directory ending in `/`; undefined: no mirror, and every
 * file comes from GitHub. Not the repository's address: the image's trust
 * entry is found by {@link DEFAULT_PACKAGE_REPO_URL}. Setting it: "The
 * package mirror" in docs/MAINTAINING.md. */
export const PACKAGE_MIRROR_URL: string | undefined = undefined;

/** The repository this build or server ships: the default unless
 * `PLAYGROUND_PACKAGE_REPO_URL` names another (empty: the default). Throws,
 * which stops the build, on one that is not an https URL (http only on
 * localhost, for a repository served next to the page while testing), or
 * that has credentials, a query, a fragment, or a character a CSP source
 * cannot hold. Always a directory, ending in `/`. */
export function packageRepoUrl(
  env: (name: string) => string | undefined = denoEnv,
): string {
  const value = env("PLAYGROUND_PACKAGE_REPO_URL")?.trim();
  if (!value) return DEFAULT_PACKAGE_REPO_URL;
  const refuse = (why: string) =>
    new Error(`PLAYGROUND_PACKAGE_REPO_URL ${value}: ${why}`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse("not a URL");
  }
  // No `[::1]`: a CSP host source cannot hold an IPv6 address.
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw refuse("not https (http only for localhost)");
  }
  if (url.username || url.password || /[?#]/.test(value)) {
    throw refuse("has credentials, a query or a fragment");
  }
  // `;` and `,` end a CSP directive and a policy; quotes mark its keywords.
  if (/[;,'"]/.test(url.href)) throw refuse("cannot be a CSP source");
  // `*` in a CSP host source is a wildcard: `https://*/` would admit every host.
  if (url.href.includes("*")) throw refuse("has a wildcard");
  return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

/** What `connect-src` must allow for repository `url`: its files, not
 * every file its host serves. YurtOS/yurt-packages' every branch, as
 * before, and its mirror; another repository's directory. */
export function packageSources(
  url: string,
  mirror: string | undefined = PACKAGE_MIRROR_URL,
): string[] {
  return url === DEFAULT_PACKAGE_REPO_URL
    ? [
      "https://raw.githubusercontent.com/YurtOS/yurt-packages/",
      ...(mirror === undefined ? [] : [mirror]),
    ]
    : [url];
}

/** Where a server's page reads which trust entry its packages belong to. */
export const PACKAGES_CONFIG_PATH = "config/packages.json";

/** The entry's id in {@link PACKAGES_CONFIG_PATH}'s JSON. Throws on anything
 * that is not one: a page that guessed could pick another signer. */
export function packageRepoIdOf(config: unknown): string {
  const id = (config as { repoId?: unknown } | null)?.repoId;
  // pkg's own rule for an id (yurt-pkg `validate_package_name`).
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(id)) {
    throw new Error(`${PACKAGES_CONFIG_PATH}: no repository id`);
  }
  return id;
}

export async function loadPackageRepoId(
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  // The boot waits for this: a server that does not answer must not hold it.
  const signal = AbortSignal.timeout(10_000);
  let config: unknown;
  try {
    const response = await fetchFn(siteUrl(`./${PACKAGES_CONFIG_PATH}`), {
      signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    config = await response.json();
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(`${PACKAGES_CONFIG_PATH}: ${why}`);
  }
  return packageRepoIdOf(config);
}
