/**
 * The self-hosted server's settings: environment variables, read and checked
 * once, at start. A setting that is unknown, malformed or does not go with
 * another stops the start with one line that says why.
 */
import { join } from "node:path";

export type Settings = {
  /** The address users open. */
  origin: URL;
  /** What a user types to sign in; undefined with `YURT_ACCESS=open`. */
  code?: string;
  /** The server speaks HTTPS itself. */
  tls?: { cert: string; key: string };
  /** The operator's own image, instead of the one the site was built with. */
  image?: string;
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
];
/** 128 random bits, written in hex ({@link newCode}). */
const CODE_LENGTH = 32;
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
    if (value === "") throw new SettingsError(`${name} is empty`);
  }
  const origin = originOf(env.YURT_ORIGIN);
  const code = await accessCode(env.YURT_ACCESS, env.YURT_ACCESS_CODE_FILE);
  const { YURT_TLS_CERT: cert, YURT_TLS_KEY: key } = env;
  if ((cert === undefined) !== (key === undefined)) {
    throw new SettingsError("YURT_TLS_CERT and YURT_TLS_KEY go together");
  }
  if (cert !== undefined && origin.protocol !== "https:") {
    throw new SettingsError("YURT_TLS_CERT is set, but YURT_ORIGIN is http");
  }
  const image = join(data, "image.yurtimg");
  return {
    origin,
    code,
    tls: cert === undefined ? undefined : {
      cert: await readFile("YURT_TLS_CERT", cert),
      key: await readFile("YURT_TLS_KEY", key),
    },
    image: await isMounted(image) ? image : undefined,
  };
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
  if (code.length < CODE_LENGTH || /\s/.test(code)) {
    throw new SettingsError(
      `YURT_ACCESS_CODE_FILE does not hold one code of ${CODE_LENGTH} characters or more; new-code makes one`,
    );
  }
  return code;
}

async function readFile(name: string, path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    throw new SettingsError(`${name}: cannot read ${path}: ${reason(error)}`);
  }
}

/** Whether the operator mounted a file at `path`. One that is there and
 * cannot be read is an error, not an absence. */
async function isMounted(path: string): Promise<boolean> {
  try {
    using file = await Deno.open(path);
    if ((await file.stat()).isFile) return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw new SettingsError(`cannot read ${path}: ${reason(error)}`);
  }
  throw new SettingsError(`${path} is not a file`);
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
