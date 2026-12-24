/**
 * Who may use the self-hosted server. A user types the access code once and
 * gets a cookie: a random session id and when it ends, signed with a key made
 * at start. Nothing is stored but the ids signed out early, so a restart
 * signs everyone out.
 */
import { Buffer } from "node:buffer";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_MS = 12 * 60 * 60 * 1000;

export type Session = { id: string; expires: number };

export type Access = {
  /** The session `request`'s cookie holds, if it is genuine, not over and
   * not signed out. */
  session(request: Request): Session | undefined;
  /** Whether `given` is the access code. */
  isCode(given: string): boolean;
  /** A new session, and the `Set-Cookie` value that holds it. */
  signIn(): { id: string; cookie: string };
  /** When `session` ends: 0 once it was signed out. */
  deadline(session: Session): number;
  /** End `session` before its time; the `Set-Cookie` value that drops it. */
  signOut(session: Session): string;
};

export function createAccess(
  { origin, code, now = Date.now }: {
    origin: URL;
    code?: string;
    now?: () => number;
  },
): Access {
  const key = randomBytes(32);
  const secure = origin.protocol === "https:";
  // `__Host-`: no other host name, and no page over http, can set it.
  const name = secure ? "__Host-yurt-session" : "yurt-session";
  const attributes = `; Path=/; HttpOnly; SameSite=Lax${
    secure ? "; Secure" : ""
  }`;
  /** Ids signed out, and when each would have ended by itself. No limit: to
   * forget one would let its cookie back in, and each is about 100 bytes. */
  const signedOut = new Map<string, number>();

  const mac = (text: string) => createHmac("sha256", key).update(text).digest();
  /** In constant time, whatever the lengths. */
  const same = (a: string, b: string) => timingSafeEqual(mac(a), mac(b));

  const read = (cookie: string): Session | undefined => {
    const match = /^([\w-]{22})\.(\d{1,15})\.([\w-]{43})$/.exec(cookie);
    if (match === null) return undefined;
    const [, id, expires, signature] = match;
    const session = { id, expires: Number(expires) };
    return timingSafeEqual(
        mac(`${id}.${expires}`),
        Buffer.from(signature, "base64url"),
      ) && now() < session.expires && !signedOut.has(id)
      ? session
      : undefined;
  };

  return {
    session(request) {
      for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
        const at = pair.indexOf("=");
        if (pair.slice(0, at).trim() !== name) continue;
        const session = read(pair.slice(at + 1).trim());
        if (session !== undefined) return session;
      }
      return undefined;
    },
    isCode: (given) => code !== undefined && same(given, code),
    signIn() {
      const id = randomBytes(16).toString("base64url");
      const body = `${id}.${now() + SESSION_MS}`;
      const value = `${body}.${mac(body).toString("base64url")}`;
      return {
        id,
        cookie: `${name}=${value}; Max-Age=${SESSION_MS / 1000}${attributes}`,
      };
    },
    deadline: ({ id, expires }) => signedOut.has(id) ? 0 : expires,
    signOut({ id, expires }) {
      for (const [old, end] of signedOut) {
        if (end <= now()) signedOut.delete(old);
      }
      signedOut.set(id, expires);
      return `${name}=; Max-Age=0${attributes}`;
    },
  };
}
