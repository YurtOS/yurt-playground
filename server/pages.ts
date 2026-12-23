import { isolationHeaders } from "../src/site_files.ts";

/** The few pages the server itself shows: signing in and out, and what is not
 * there with the operator's own image. No script, and a policy of their own:
 * the site's forbids forms. */

const PAGE_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

const escaped = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(
  title: string,
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title}</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 15vh auto; padding: 0 1rem; color-scheme: light dark }
input, button { font: inherit; padding: .4rem .6rem }
input { width: 100%; box-sizing: border-box; margin: .3rem 0 1rem }
</style>
<h1>${title}</h1>
${body}
</html>
`,
    {
      status,
      headers: {
        ...isolationHeaders(true),
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": PAGE_POLICY,
        "Cache-Control": "no-store",
        ...headers,
      },
    },
  );
}

/** `to`: the path to go on to. */
export function signInPage(to: string, refused = false): Response {
  return page(
    "Sign in",
    `${
      refused ? '<p role="alert">That is not the access code.</p>\n' : ""
    }<form method="post" action="/signin">
<input type="hidden" name="return" value="${escaped(to)}">
<label>Access code
<input type="password" name="code" autocomplete="current-password" required autofocus></label>
<button>Sign in</button>
</form>`,
    refused ? 403 : 200,
  );
}

export function signOutPage(): Response {
  return page(
    "Sign out",
    `<p>A sandbox that is still open in this browser keeps running in its tab, without packages or network. Close the tab to end it.</p>
<form method="post" action="/signout"><button>Sign out</button></form>`,
  );
}

export function signedOutPage(cookie: string): Response {
  return page(
    "Signed out",
    `<p>Close the tabs that still show a sandbox.</p>
<p><a href="/signin">Sign in again</a></p>`,
    200,
    { "Set-Cookie": cookie },
  );
}

export function noJupyterPage(): Response {
  return page(
    "Not on this server",
    `<p>The full-page Notebook and JupyterLab start from a saved sandbox that belongs to Yurt's own image. This server runs an image of its own, so they cannot start here. The notebook on the <a href="/">home page</a> works.</p>`,
    404,
  );
}
