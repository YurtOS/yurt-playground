/**
 * Where the in-tab sandbox's network relay is (src/network.ts, #380), and
 * the Turnstile widget a page passes before the relay gives it a token:
 * the two settings, {@link NETWORK_RELAY} and {@link TURNSTILE_SITE_KEY}.
 * The build ships them beside the page as config/network.json, which the
 * page reads, and the policy (src/csp.ts) admits the relay and Turnstile.
 * A null relay means the tab has no network and shows no toggle.
 *
 * Someone serving the page themselves names their own relay without
 * editing this file: the build and the local server read
 * `PLAYGROUND_NETWORK_RELAY` and its companions ({@link networkConfig},
 * docs/SELF_HOSTED_RELAY.md).
 */

/** The relay's base URL (`https://…`), or null: no network for the tab. */
export const NETWORK_RELAY: string | null =
  "https://yurt-relay.ofersa.workers.dev";
/** The relay's Turnstile widget's site key; required with a relay. */
export const TURNSTILE_SITE_KEY: string | null = "0x4AAAAAAGIkiU4u8tEeEsWq";

/** The action the widget runs; the relay checks siteverify reports it. */
export const TURNSTILE_ACTION = "relay-token";

/** Where Turnstile's script and challenge frame come from. */
export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

export type NetworkConfig = {
  /** The relay's base URL (`https://…`), or null. */
  relay: string | null;
  turnstileSiteKey: string | null;
  /** "none": the relay gives this page a token without a Turnstile answer
   * (relay/deno.ts `RELAY_HUMAN_CHECK=none`), so there is no site key. */
  humanCheck?: "none";
  /** The ports the relay lets through, when they are not
   * {@link DEFAULT_PORTS}: the page refuses the rest itself. */
  ports?: number[];
  /** The private IPv4 networks the relay reaches besides public addresses
   * (its `RELAY_PRIVATE_NETS`), each a canonical `a.b.c.d/n`: the kernel's
   * egress check admits them too (`HostState.egressPrivateNets`). */
  privateNets?: string[];
};

/** The ports a relay lets through unless its operator chose others
 * (relay/policy.ts): HTTP, HTTPS and git's own protocol. */
export const DEFAULT_PORTS: readonly number[] = [80, 443, 9418];

/** A configured network: the relay's origin, the widget's site key unless
 * the relay asks for no Turnstile answer, the ports it lets through, and
 * the private networks it reaches, if any. */
export type Network = {
  relay: string;
  siteKey?: string;
  ports: number[];
  privateNets?: string[];
};

export const NETWORK_CONFIG_PATH = "config/network.json";

/** The network `config` names, or `undefined` when it names no relay.
 * Throws on a relay that is not an http(s) URL, one with neither a site
 * key nor `humanCheck: "none"` (or with both), ports that are not
 * ports, or private networks that are not canonical IPv4 networks. */
export function networkOf(config: unknown): Network | undefined {
  const { relay, turnstileSiteKey, humanCheck, ports, privateNets } =
    (config ?? {}) as Partial<NetworkConfig>;
  if (relay === null || relay === undefined) return undefined;
  if (typeof relay !== "string") throw new Error("network relay: not a URL");
  const url = new URL(relay);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`network relay ${relay}: not an http(s) URL`);
  }
  if (humanCheck !== undefined && humanCheck !== "none") {
    throw new Error(`network relay: humanCheck is ${humanCheck}, not "none"`);
  }
  const hasKey = typeof turnstileSiteKey === "string" &&
    turnstileSiteKey !== "";
  if (humanCheck === "none" && hasKey) {
    throw new Error("network relay: a Turnstile site key and no human check");
  }
  if (humanCheck !== "none" && !hasKey) {
    throw new Error("network relay: no Turnstile site key");
  }
  if (
    ports !== undefined &&
    (!Array.isArray(ports) || ports.length === 0 ||
      ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535))
  ) {
    throw new Error("network relay: ports are not a list of ports");
  }
  if (privateNets !== undefined) {
    if (
      !Array.isArray(privateNets) || privateNets.length === 0 ||
      privateNets.some((net) => typeof net !== "string")
    ) {
      throw new Error("network relay: private networks are not a list");
    }
    // The relay's rule (relay/policy.ts inNets) and the kernel's
    // (parseEgressPrivateNets): a canonical dotted quad, a prefix 0-32
    // without leading zeros, no host bits. Checked here rather than
    // imported: installed copies of the page carry src/, not relay/.
    for (const net of privateNets) {
      if (!isIpv4Net(net)) {
        throw new Error(
          `network relay: private networks: not an IPv4 network: ${net}`,
        );
      }
    }
  }
  return {
    relay: url.origin,
    ...(hasKey ? { siteKey: turnstileSiteKey } : {}),
    ports: [...(ports ?? DEFAULT_PORTS)],
    ...(privateNets !== undefined ? { privateNets: [...privateNets] } : {}),
  };
}

/** The process's environment under Deno (the build, the local server);
 * nothing in a browser, where the page reads config/network.json, and
 * nothing for a script run without `--allow-env` (the artifact installers,
 * which import the site's paths and serve nothing): asking there would
 * stop it. */
export function denoEnv(name: string): string | undefined {
  const deno = (globalThis as {
    Deno?: {
      env: { get(name: string): string | undefined };
      permissions: {
        querySync(d: { name: "env"; variable: string }): { state: string };
      };
    };
  }).Deno;
  if (deno === undefined) return undefined;
  return deno.permissions.querySync({ name: "env", variable: name }).state ===
      "granted"
    ? deno.env.get(name)
    : undefined;
}

/** The network this build or server ships: the relay above, unless
 * `PLAYGROUND_NETWORK_RELAY` is set. Set, it names another relay (empty:
 * none), which then needs its own `PLAYGROUND_TURNSTILE_SITE_KEY` or
 * `PLAYGROUND_NETWORK_HUMAN_CHECK=none` (the built-in key belongs to the
 * built-in relay), and may let other ports through
 * (`PLAYGROUND_NETWORK_PORTS`, comma-separated, as its `RELAY_PORTS`) and
 * private networks (`PLAYGROUND_NETWORK_PRIVATE_NETS`, comma- or
 * space-separated, as its `RELAY_PRIVATE_NETS`). */
export function networkConfig(
  env: (name: string) => string | undefined = denoEnv,
): NetworkConfig {
  const relay = env("PLAYGROUND_NETWORK_RELAY");
  const key = env("PLAYGROUND_TURNSTILE_SITE_KEY")?.trim();
  const ports = env("PLAYGROUND_NETWORK_PORTS");
  const check = env("PLAYGROUND_NETWORK_HUMAN_CHECK");
  const nets = env("PLAYGROUND_NETWORK_PRIVATE_NETS")?.trim();
  if (relay === undefined || relay === "") {
    // A companion without its relay would quietly ship Yurt's relay (or
    // none) where another was meant.
    if (key || ports || check || nets) {
      throw new Error(
        "network relay: PLAYGROUND_TURNSTILE_SITE_KEY, PLAYGROUND_NETWORK_PORTS, " +
          "PLAYGROUND_NETWORK_HUMAN_CHECK or PLAYGROUND_NETWORK_PRIVATE_NETS " +
          "is set without PLAYGROUND_NETWORK_RELAY",
      );
    }
    return relay === undefined
      ? { relay: NETWORK_RELAY, turnstileSiteKey: TURNSTILE_SITE_KEY }
      : { relay: null, turnstileSiteKey: null };
  }
  return {
    relay,
    turnstileSiteKey: key || null,
    ...(check ? { humanCheck: check as "none" } : {}),
    // The relay's own rule for a port (relay/policy.ts portsOf); what is
    // not one becomes NaN, which networkOf refuses.
    ...(ports
      ? {
        ports: ports.split(",").map((p) =>
          /^[1-9]\d{0,4}$/.test(p.trim()) ? Number(p.trim()) : NaN
        ),
      }
      : {}),
    // Empty entries between separators are dropped; a list with none left
    // is one networkOf refuses.
    ...(nets ? { privateNets: nets.split(/[\s,]+/).filter((n) => n) } : {}),
  };
}

/** The network this build ships, if any. */
export const CONFIGURED_NETWORK: Network | undefined = networkOf(
  networkConfig(),
);

/** The relay this build ships, if any. */
export const CONFIGURED_RELAY: string | undefined = CONFIGURED_NETWORK?.relay;

/** config/network.json as the build and the local servers ship it. */
export function networkConfigJson(): string {
  return JSON.stringify(networkConfig());
}

/** What `connect-src` needs for `relay`: its origin for `/token` and
 * `/dns`, and the same host's WebSocket scheme for `/tcp`. */
export function relaySources(relay: string): string[] {
  const url = new URL(relay);
  return [
    url.origin,
    `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`,
  ];
}

/** `a.b.c.d/n` written canonically: no leading zeros, octets 0-255, a
 * prefix 0-32, and no bits set past the prefix. */
export function isIpv4Net(net: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(net);
  if (!m) return false;
  const parts = m.slice(1);
  if (parts.some((p) => (p.length > 1 && p[0] === "0") || Number(p) > 255)) {
    return false;
  }
  const bits = Number(parts[4]);
  if (bits > 32) return false;
  const [a, b, c, d] = parts.slice(0, 4).map(Number);
  const value = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((value & mask) >>> 0) === value;
}
