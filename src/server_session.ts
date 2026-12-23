/**
 * On a self-hosted server's page: whether the sign-in it runs under is still
 * good. A session ends after its time, by signing out, or with the server;
 * the sandbox in the tab outlives it. So the tab is never sent to the sign-in
 * page. It says what happened, and goes on in the next session once someone
 * signs in again in another tab.
 *
 * A browser does not say why a request or a connection failed. Whatever may
 * be the session's end therefore only raises a doubt, and the server's answer
 * to `GET /session` (server/server.ts) decides.
 *
 * Every page that runs a sandbox calls {@link watchServerSession}, and the
 * coordinator, which fetches for as long as it runs, {@link
 * tellSessionDoubts}. On a page no server serves both do nothing.
 */
import { SERVER_PAGE } from "./package_repo_url.ts";
import { siteUrl } from "./site_url.ts";

/** Worker to page: something failed as it would after the session's end. */
const DOUBT = "session-doubt";
/** Page to worker: the session is over, or another one took its place. */
export const SESSION_CHANGED = "session-changed";
/** How soon a tab asks again when its session is over, or it got no answer. */
const RETRY_MS = 5_000;
const ANSWER_MS = 10_000;

/** Whose session it is, and which settings the server runs with. */
export type ServerSession = { id: string; settings: string };
/** `undefined`: it did not say. */
export type SessionAnswer = ServerSession | "over" | undefined;
export type SessionNotice = "over" | "settings" | undefined;

async function askServer(plain: typeof fetch = fetch): Promise<SessionAnswer> {
  const response = await plain(siteUrl("./session"), {
    cache: "no-store",
    signal: AbortSignal.timeout(ANSWER_MS),
  });
  if (response.status === 401) return "over";
  return response.ok ? await response.json() : undefined;
}

/** The answer when the page was loaded: a sandbox may start much later, and
 * what it runs is of this page's version. */
let loaded = SERVER_PAGE && "document" in globalThis
  ? askServer().catch(() => undefined)
  : undefined;

/** Follow the page's session: returns what to call on a doubt. */
export function followSession({ ask, changed, show, later }: {
  ask(): Promise<SessionAnswer>;
  /** What belonged to the old session is of no use any more. */
  changed(): void;
  show(notice: SessionNotice): void;
  later(run: () => void): void;
}): () => void {
  let first: ServerSession | undefined;
  let current: string | undefined;
  let over = false;
  let unanswered = false;
  let asking = false;
  let again = false;

  const take = (answer: SessionAnswer) => {
    unanswered = answer === undefined;
    if (answer === undefined) return;
    if (answer === "over") {
      if (!over) changed();
      over = true;
      show("over");
      return;
    }
    first ??= answer;
    if (answer.id !== current) changed();
    current = answer.id;
    over = false;
    // The page read its settings once, when it started.
    show(answer.settings === first.settings ? undefined : "settings");
  };
  const doubt = async () => {
    // An answer under way may be from before what raised this doubt.
    again = true;
    if (asking) return;
    asking = true;
    while (again) {
      again = false;
      take(await ask().catch(() => undefined));
    }
    asking = false;
    if (over || unanswered) later(doubt);
  };
  void doubt();
  return () => void doubt();
}

/** Call `doubt` whenever a `fetch` of this page or worker is answered 401.
 * Returns the `fetch` that does not. */
function watchFetch(doubt: () => void): typeof fetch {
  const plain = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (...args) => {
    const response = await plain(...args);
    if (response.status === 401) doubt();
    return response;
  };
  return plain;
}

/** In a worker: tell the page of every doubt. Returns what to call on one
 * that is not a fetch's. */
export function tellSessionDoubts(
  post: (message: { type: typeof DOUBT }) => void,
): () => void {
  if (!SERVER_PAGE) return () => {};
  const doubt = () => post({ type: DOUBT });
  watchFetch(doubt);
  return doubt;
}

/** Add a sandbox to the page's watch. */
type Watch = (worker: Worker, changed: () => void) => void;

/** In a page whose sandbox runs in `worker`; `changed` drops what the page
 * itself keeps of the old session. */
export function watchServerSession(
  worker: Worker,
  changed: () => void = () => {},
): void {
  if (!SERVER_PAGE) return;
  // One watch a page: JupyterLab's two kernels are two bundles.
  const page = globalThis as { yurtServerSession?: Watch };
  (page.yurtServerSession ??= startWatch())(worker, changed);
}

function startWatch(): Watch {
  const sandboxes: [Worker, () => void][] = [];
  let doubt = () => {};
  const plain = watchFetch(() => doubt());
  let timer: ReturnType<typeof setTimeout> | undefined;
  doubt = followSession({
    ask() {
      const answer = loaded ?? askServer(plain);
      loaded = undefined;
      return answer;
    },
    changed() {
      for (const [worker, changed] of sandboxes) {
        changed();
        worker.postMessage({ type: SESSION_CHANGED });
      }
    },
    show: (notice) => showNotice(document, notice),
    later(run) {
      clearTimeout(timer);
      timer = setTimeout(run, RETRY_MS);
    },
  });
  doubt(); // That was the answer of then.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") doubt();
  });
  return (worker, changed) => {
    sandboxes.push([worker, changed]);
    worker.addEventListener("message", ({ data }) => {
      if (data?.type === DOUBT) doubt();
    });
  };
}

const NOTICES = {
  over: {
    text: "You are signed out. A sandbox that runs in this tab goes on " +
      "without packages or network.",
    link: "Sign in again in a new tab",
    href: "./signin",
  },
  settings: {
    text: "This server's settings have changed. This tab still runs with the " +
      "old ones: save your work, then go on in a new tab.",
    link: "Open a new tab",
    href: "./",
  },
};

function showNotice(doc: Document, notice: SessionNotice): void {
  const id = "server-session";
  const shown = doc.getElementById(id);
  if (shown?.dataset.notice === notice) return;
  shown?.remove();
  if (notice === undefined) return;
  const { text, link, href } = NOTICES[notice];
  const box = doc.createElement("div");
  box.id = id;
  box.dataset.testid = id;
  box.dataset.notice = notice;
  box.setAttribute("role", "status");
  // As the notebook pages' other panels (src/network_toggle.ts), at the top.
  box.style.cssText = "position: fixed; top: 12px; left: 50%; " +
    "transform: translateX(-50%); z-index: 10001; box-sizing: border-box; " +
    "max-width: min(640px, calc(100vw - 24px)); padding: 8px 12px; " +
    "border: 1px solid #e6e1d7; border-radius: 6px; " +
    "background: #1f2430; color: #e6e1d7; " +
    "font: 14px/1.5 system-ui, sans-serif";
  const a = doc.createElement("a");
  a.href = siteUrl(href);
  a.target = "_blank";
  a.textContent = link;
  // The notebook pages' own styles take both away.
  a.style.cssText = "color: inherit; text-decoration: underline";
  const close = doc.createElement("button");
  close.type = "button";
  close.textContent = "Hide";
  close.style.cssText = "margin-left: 12px; font: inherit; color: inherit; " +
    "background: none; border: 1px solid #5c6370; border-radius: 4px; " +
    "cursor: pointer";
  close.onclick = () => box.hidden = true;
  doc.body.append(box);
  // A screen reader says what changes in a box that is there.
  setTimeout(() => box.append(`${text} `, a, close), 100);
}
