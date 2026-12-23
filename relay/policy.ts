/**
 * What the relay lets a tab reach: three ports, and public unicast
 * addresses only. The address rules mirror the Yurt runtime's egress
 * guard (the desktop app's), plus addresses it does not list (three
 * special-purpose /24s, AS112 and AMT, and Azure's platform address):
 * "public" is defined positively, so anything not provably routable global
 * unicast is refused.
 *
 * Dependency-free: the Cloudflare Worker and the Deno server both use it.
 */

/** HTTP, HTTPS and git's own protocol. */
export const ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443, 9418]);

type V4 = [number, number, number, number];
type V6 = number[]; // eight 16-bit segments

function parseV4(s: string): V4 | undefined {
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  const out: number[] = [];
  for (const part of parts) {
    // Canonical dotted quad only: no leading zeros, no octal or hex forms.
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const n = Number(part);
    if (n > 255) return undefined;
    out.push(n);
  }
  return out as V4;
}

function parseV6(s: string): V6 | undefined {
  if (s.includes("%")) return undefined; // no zone ids: link-local only
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const segments = (part: string): number[] | undefined => {
    if (part === "") return [];
    const out: number[] = [];
    const pieces = part.split(":");
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      if (piece.includes(".") && i === pieces.length - 1) {
        const v4 = parseV4(piece);
        if (v4 === undefined) return undefined;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return undefined;
      out.push(parseInt(piece, 16));
    }
    return out;
  };
  const head = segments(halves[0]);
  if (head === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const tail = segments(halves[1]);
  if (tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

function publicV4(a: V4): boolean {
  const [x, y, z, w] = a;
  return !(
    x === 0 || // this network
    x === 10 || // private
    x === 127 || // loopback
    (x === 100 && y >= 64 && y <= 127) || // CGNAT
    (x === 168 && y === 63 && z === 129 && w === 16) || // Azure platform
    (x === 169 && y === 254) || // link-local, cloud metadata
    (x === 172 && y >= 16 && y <= 31) || // private
    (x === 192 && y === 0 && z === 0) || // IETF protocol assignments
    (x === 192 && y === 0 && z === 2) || // documentation
    (x === 192 && y === 88 && z === 99) || // 6to4 relay anycast
    (x === 192 && y === 31 && z === 196) || // AS112-v4
    (x === 192 && y === 52 && z === 193) || // AMT
    (x === 192 && y === 175 && z === 48) || // AS112 direct delegation
    (x === 192 && y === 168) || // private
    (x === 198 && (y === 18 || y === 19)) || // benchmarking
    (x === 198 && y === 51 && z === 100) || // documentation
    (x === 203 && y === 0 && z === 113) || // documentation
    x >= 224 // multicast, reserved, broadcast
  );
}

function embeddedV4(s: V6): V4 | undefined {
  const v4 = (
    hi: number,
    lo: number,
  ): V4 => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  const zeroHead = s.slice(0, 5).every((x) => x === 0);
  if (zeroHead && s[5] === 0xffff) return v4(s[6], s[7]); // ::ffff:a.b.c.d
  if (zeroHead && s[5] === 0 && (s[6] !== 0 || s[7] > 1)) return v4(s[6], s[7]);
  if (s[0] === 0x2002) return v4(s[1], s[2]); // 6to4
  if (s[0] === 0x2001 && s[1] === 0) return v4(~s[6] & 0xffff, ~s[7] & 0xffff); // Teredo
  return undefined;
}

function publicV6(s: V6): boolean {
  const v4 = embeddedV4(s);
  if (v4 !== undefined) return publicV4(v4);
  if ((s[0] & 0xe000) !== 0x2000) return false; // only 2000::/3 is global unicast
  return !(
    (s[0] === 0x2001 && s[1] === 0x0db8) || // documentation
    (s[0] & 0xfff0) === 0x3ff0 || // documentation
    (s[0] === 0x2001 && s[1] === 0x0002 && s[2] === 0) // benchmarking
  );
}

/** Whether `ip`, a numeric address, is routable global unicast. Anything
 * that is not a numeric address is not. */
export function isPublicAddress(ip: string): boolean {
  const v4 = parseV4(ip);
  if (v4 !== undefined) return publicV4(v4);
  const v6 = parseV6(ip.replace(/^\[|\]$/g, ""));
  return v6 !== undefined && publicV6(v6);
}

/** Whether `ip` is a numeric IPv4 address (the guest's own addresses are). */
export function isIpv4(ip: string): boolean {
  return parseV4(ip) !== undefined;
}

/** A DNS name the relay will resolve: letters, digits, hyphens and dots,
 * at most 253 characters, with a dot (no single-label names). */
export function isHostname(name: string): boolean {
  if (name.length > 253 || !name.includes(".")) return false;
  return name.replace(/\.$/, "").split(".").every((label) =>
    /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)
  );
}

/** Who a caller is, for counting: an IPv4 address as it is, an IPv6
 * address by its /64 (one subscriber's prefix, inside which a client can
 * pick any address), unless it carries an IPv4 address (mapped, NAT64,
 * 6to4, Teredo): then that IPv4 address. Anything else as it is. */
export function clientKey(address: string): string {
  if (parseV4(address) !== undefined) return address;
  const v6 = parseV6(address.replace(/^\[|\]$/g, ""));
  if (v6 === undefined) return address;
  const nat64 = v6[0] === 0x64 && v6[1] === 0xff9b &&
    v6.slice(2, 6).every((x) => x === 0);
  const v4 = nat64
    ? [v6[6] >> 8, v6[6] & 0xff, v6[7] >> 8, v6[7] & 0xff]
    : embeddedV4(v6);
  if (v4 !== undefined) return v4.join(".");
  return `${v6.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

/** What a relay lets a tab reach: these ports, at addresses `address`
 * passes, and with `names` only at those one of its names answered with. */
export type Reach = {
  ports: ReadonlySet<number>;
  address(ip: string): boolean;
  names?: {
    /** Whether `name`, in lower case, may be looked up. */
    allows(name: string): boolean;
    /** Whether an answer for `name` may be this address, one that
     * `address` passes. */
    answer(name: string, ip: string): boolean;
  };
};

/** The default, and the only reach the deployed Worker has. */
export const PUBLIC_REACH: Reach = {
  ports: ALLOWED_PORTS,
  address: isPublicAddress,
};

/** A comma-separated port list (`RELAY_PORTS`); throws on anything that
 * is not a port. */
export function portsOf(text: string): Set<number> {
  const ports = new Set<number>();
  for (const part of text.split(",").map((p) => p.trim())) {
    if (!/^[1-9]\d{0,4}$/.test(part) || Number(part) > 65535) {
      throw new Error(`not a port: ${part}`);
    }
    ports.add(Number(part));
  }
  return ports;
}

/** Never reachable, whatever an operator lists: "this network", the relay
 * host's own loopback, Azure's platform address (it serves the host's own
 * VM), link-local (cloud metadata lives there), and multicast and above. */
const NEVER: readonly { value: number; mask: number }[] = [
  { value: 0x00000000, mask: 0xff000000 }, // 0.0.0.0/8
  { value: 0x7f000000, mask: 0xff000000 }, // 127.0.0.0/8
  { value: 0xa83f8110, mask: 0xffffffff }, // 168.63.129.16
  { value: 0xa9fe0000, mask: 0xffff0000 }, // 169.254.0.0/16
  { value: 0xe0000000, mask: 0xe0000000 }, // 224.0.0.0/3
];

/** Whether `ip` is an IPv4 address inside one of `nets`, a comma-separated
 * list of IPv4 networks (`10.20.0.0/16`), and outside {@link NEVER};
 * throws on a malformed list. */
export function inNets(text: string): (ip: string) => boolean {
  const nets = text.split(",").map((part) => {
    const [base, bits, ...rest] = part.trim().split("/");
    const address = parseV4(base ?? "");
    if (
      address === undefined || rest.length > 0 ||
      !/^(0|[1-9]\d?)$/.test(bits ?? "") || Number(bits) > 32
    ) {
      throw new Error(`not an IPv4 network: ${part.trim()}`);
    }
    const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    const value = toInt(address);
    if ((value & mask) >>> 0 !== value) {
      throw new Error(`not an IPv4 network (host bits set): ${part.trim()}`);
    }
    return { value, mask };
  });
  return (ip) => {
    const address = parseV4(ip);
    if (address === undefined) return false;
    const value = toInt(address);
    const inside = (net: { value: number; mask: number }) =>
      (value & net.mask) >>> 0 === net.value;
    return nets.some(inside) && !NEVER.some(inside);
  };
}

function toInt(a: V4): number {
  return ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
}

/** An allowed name as the sandbox profile writes one: exact, or
 * `*.suffix` for every name below the suffix, at any depth. */
function nameEntry(text: string): string {
  const entry = text.trim().toLowerCase();
  // `*.corp` is a suffix too; a name alone needs its dot.
  const name = entry.replace(/^\*\./, "any.");
  // No name ends in a number; an address is not looked up, so one listed
  // here would open nothing.
  if (!isHostname(name) || /(^|\.)\d*$/.test(name)) {
    throw new Error(`not a name or *.suffix: ${text.trim()}`);
  }
  return entry;
}

/** Whether `name` (or a narrower `*.suffix`) is within `entry`. */
function covers(entry: string, name: string): boolean {
  return entry === name ||
    (entry.startsWith("*.") && name.endsWith(entry.slice(1)));
}

/** Names, comma-separated, as {@link nameEntry} reads each. */
const namesOf = (text: string) => text.split(",").map(nameEntry);

/** The reach a relay's operator configured: `ports` in place of the
 * default three, and `privateNets` reachable besides public addresses.
 * Either unset keeps the default for it. `allow` narrows it to the names it
 * lists; unset or `*`, any address is reached with no lookup. With a list,
 * only the `privateNames` in it may answer with an address in
 * `privateNets`: whoever runs the DNS of another could point it inside.
 * Throws on a malformed list, and on lists that do not fit together. */
export function reachOf(
  ports: string | undefined,
  privateNets: string | undefined,
  allow?: string,
  privateNames?: string,
): Reach {
  const extra = privateNets === undefined || privateNets.trim() === ""
    ? undefined
    : inNets(privateNets);
  const list = allow === undefined || allow.trim() === "*"
    ? undefined
    : namesOf(allow);
  const inside = privateNames === undefined || privateNames.trim() === ""
    ? []
    : namesOf(privateNames);
  if (inside.length > 0 && (extra === undefined || allow === undefined)) {
    throw new Error("private names without private networks and a list");
  }
  if (list !== undefined && extra !== undefined && inside.length === 0) {
    throw new Error("private networks without private names");
  }
  for (const name of list === undefined ? [] : inside) {
    if (!list!.some((entry) => covers(entry, name))) {
      throw new Error(`a private name that is not an allowed one: ${name}`);
    }
  }
  const within = (entries: string[], name: string) =>
    entries.some((entry) => covers(entry, name.replace(/\.$/, "")));
  return {
    ...(list === undefined ? {} : {
      names: {
        allows: (name) => within(list, name),
        answer: (name, ip) => isPublicAddress(ip) || within(inside, name),
      },
    }),
    ports: ports === undefined || ports.trim() === ""
      ? ALLOWED_PORTS
      : portsOf(ports),
    address: extra === undefined
      ? isPublicAddress
      : (ip) => isPublicAddress(ip) || extra(ip),
  };
}
