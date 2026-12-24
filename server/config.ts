/**
 * The self-hosted server's settings: environment variables, read and checked
 * once, at start. A setting that is unknown, malformed or does not go with
 * another stops the start with one line that says why.
 */
import { createPrivateKey, X509Certificate } from "node:crypto";
import { join } from "node:path";
import { type Reach, reachOf } from "../relay/policy.ts";
import { packageRepoIdOf } from "../src/package_repo.ts";
import { indexDates, type Repository } from "./packages.ts";

export type Settings = {
  /** The address users open. */
  origin: URL;
  /** What a user types to sign in; undefined with `YURT_ACCESS=open`. */
  code?: string;
  /** The server speaks HTTPS itself. */
  tls?: { cert: string; key: string };
  /** The operator's own image, instead of the one the site was built with. */
  image?: string;
  /** Where packages come from; undefined: nowhere. */
  packages?: { from: Repository };
  /** The image's trust entry the packages are checked against. */
  packagesRepoId: string;
  /** What tabs may reach over the relay; undefined: there is none. */
  relay?: Relay;
};

export type Relay = {
  reach: Reach;
  /** As they were set, for the page and the record. */
  allow: string;
  privateNets?: string;
  privateNames?: string;
};

/** A setting the server does not start with; the message is for the
 * operator, and never quotes a secret. */
export class SettingsError extends Error {}

const KNOWN = [
  "YURT_ORIGIN",
  "YURT_ACCESS",
  "YURT_ACCESS_CODE_FILE",
  "YURT_TLS_CERT",
  "YURT_TLS_KEY",
  "YURT_PACKAGES",
  "YURT_PACKAGES_REPO_ID",
  "YURT_RELAY_ALLOW",
  "YURT_RELAY_PORTS",
  "YURT_RELAY_PRIVATE_NETS",
  "YURT_RELAY_PRIVATE_NAMES",
];
/** Yurt's own entry in an image's trusted-repos.toml. */
const OFFICIAL = "official";
/** 128 random bits, written in hex ({@link newCode}). */
const CODE_LENGTH = 32;
/** What fits the sign-in form with room to spare. */
const MAX_CODE_LENGTH = 1024;
/** The hosts a browser runs the page on without HTTPS. */
const LOCAL = ["localhost", "127.0.0.1"];

/** A code for `YURT_ACCESS_CODE_FILE`. */
export function newCode(): string {
  return [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH / 2))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The settings in `env`, with the operator's mounts under `data`. */
export async function readSettings(
  env: Record<string, string>,
  data = "/data",
): Promise<Settings> {
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("YURT_")) continue;
    if (!KNOWN.includes(name)) {
      throw new SettingsError(`${name} is not a setting`);
    }
    if (value.trim() === "") throw new SettingsError(`${name} is empty`);
  }
  const origin = originOf(env.YURT_ORIGIN);
  const code = await accessCode(env.YURT_ACCESS, env.YURT_ACCESS_CODE_FILE);
  const tls = await certificate(env.YURT_TLS_CERT, env.YURT_TLS_KEY);
  if (tls !== undefined && origin.protocol !== "https:") {
    throw new SettingsError("YURT_TLS_CERT is set, but YURT_ORIGIN is http");
  }
  const image = join(data, "image.yurtimg");
  return {
    origin,
    code,
    tls,
    image: await isMounted(image) ? image : undefined,
    packages: await packages(env.YURT_PACKAGES, join(data, "packages")),
    packagesRepoId: repoId(env.YURT_PACKAGES_REPO_ID),
    relay: relay(env),
  };
}

async function packages(
  from: string | undefined,
  dir: string,
): Promise<Settings["packages"]> {
  if (from !== undefined && from !== "yurt") {
    throw new SettingsError('YURT_PACKAGES can only be "yurt"');
  }
  try {
    await Deno.stat(dir);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw new SettingsError(`${dir} cannot be read`);
    }
    return from === undefined ? undefined : { from: undefined };
  }
  if (from !== undefined) {
    throw new SettingsError(`YURT_PACKAGES=yurt and ${dir} do not go together`);
  }
  await indexDates(dir).catch(() => {
    throw new SettingsError(`${dir} holds no index.json that can be read`);
  });
  return { from: { dir } };
}

function repoId(id = OFFICIAL): string {
  try {
    return packageRepoIdOf({ repoId: id });
  } catch {
    throw new SettingsError(
      "YURT_PACKAGES_REPO_ID is not the id of a trust entry",
    );
  }
}

function relay(env: Record<string, string>): Relay | undefined {
  const {
    YURT_RELAY_ALLOW: allow,
    YURT_RELAY_PORTS: ports,
    YURT_RELAY_PRIVATE_NETS: privateNets,
    YURT_RELAY_PRIVATE_NAMES: privateNames,
  } = env;
  if (allow === undefined) {
    if ((ports ?? privateNets ?? privateNames) === undefined) return undefined;
    throw new SettingsError(
      "YURT_RELAY_ALLOW is not set, but another YURT_RELAY_ setting is",
    );
  }
  try {
    const reach = reachOf(ports, privateNets, allow, privateNames);
    return { reach, allow, privateNets, privateNames };
  } catch (error) {
    const why = (error as Error).message.replace(/\s+/g, " ");
    throw new SettingsError(`YURT_RELAY_: ${why}`);
  }
}

function originOf(value: string | undefined): URL {
  if (value === undefined) {
    throw new SettingsError(
      "YURT_ORIGIN is not set: the address users open, such as https://yurt.example.com",
    );
  }
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    url === undefined || !["http:", "https:"].includes(url.protocol) ||
    url.href !== `${url.origin}/`
  ) {
    throw new SettingsError(
      "YURT_ORIGIN is not an address such as https://yurt.example.com",
    );
  }
  if (url.protocol === "http:" && !LOCAL.includes(url.hostname)) {
    throw new SettingsError(
      "YURT_ORIGIN is http: a browser runs the sandbox only over https, or on localhost",
    );
  }
  return url;
}

async function accessCode(
  access: string | undefined,
  file: string | undefined,
): Promise<string | undefined> {
  if (access !== undefined && access !== "open") {
    throw new SettingsError('YURT_ACCESS can only be "open"');
  }
  if (access === "open" && file !== undefined) {
    throw new SettingsError(
      "YURT_ACCESS=open and YURT_ACCESS_CODE_FILE do not go together",
    );
  }
  if (access === "open") return undefined;
  if (file === undefined) {
    throw new SettingsError(
      "YURT_ACCESS_CODE_FILE is not set (or YURT_ACCESS=open, for a server that lets in everyone who can reach it)",
    );
  }
  const code = (await readFile("YURT_ACCESS_CODE_FILE", file)).trim();
  if (
    code.length < CODE_LENGTH || code.length > MAX_CODE_LENGTH ||
    !/^[!-~]+$/.test(code)
  ) {
    throw new SettingsError(
      `YURT_ACCESS_CODE_FILE does not hold one code of ${CODE_LENGTH} to ${MAX_CODE_LENGTH} ASCII characters; new-code makes one`,
    );
  }
  return code;
}

async function certificate(
  certFile: string | undefined,
  keyFile: string | undefined,
): Promise<Settings["tls"]> {
  if (certFile === undefined && keyFile === undefined) return undefined;
  if (certFile === undefined || keyFile === undefined) {
    throw new SettingsError("YURT_TLS_CERT and YURT_TLS_KEY go together");
  }
  const cert = await readFile("YURT_TLS_CERT", certFile);
  // The one key that is checked: from several, Deno picks by their format.
  const key = pemBlock(
    await readFile("YURT_TLS_KEY", keyFile),
    "[A-Z ]*PRIVATE KEY",
  );
  let pair = false;
  try {
    pair = new X509Certificate(pemBlock(cert, "CERTIFICATE"))
      .checkPrivateKey(createPrivateKey(key));
  } catch {
    // One of them is something else.
  }
  if (!pair) {
    throw new SettingsError(
      "YURT_TLS_CERT and YURT_TLS_KEY do not hold a certificate and its key, in PEM",
    );
  }
  return { cert, key };
}

/** The first block in `pem` whose label matches: a file may hold others, such
 * as a chain or a key's parameters. */
function pemBlock(pem: string, label: string): string {
  return pem.match(
    new RegExp(`-----BEGIN (${label})-----[^]*?-----END \\1-----`),
  )?.[0] ?? "";
}

/** The file that the setting `name` names. A failure does not quote `path`:
 * it may be the secret itself, put where its file's name belongs. */
async function readFile(name: string, path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    throw new SettingsError(
      error instanceof Deno.errors.NotFound
        ? `${name} names no file`
        : `${name} names a file that cannot be read`,
    );
  }
}

/** Whether the operator mounted a file at `path`. One that is there and
 * cannot be read is an error, not an absence. */
async function isMounted(path: string): Promise<boolean> {
  let stat: Deno.FileInfo;
  try {
    using file = await Deno.open(path);
    stat = await file.stat();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw new SettingsError(`${path} cannot be read`);
  }
  if (!stat.isFile) throw new SettingsError(`${path} is not a file`);
  if (stat.size === 0) throw new SettingsError(`${path} is empty`);
  return true;
}
