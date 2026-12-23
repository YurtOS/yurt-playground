/**
 * The site's HTML for a self-hosted server (`build-static.ts --server`).
 * What only Yurt's own site can say or offer sits in its files between two
 * comments, and a server's build drops it:
 *
 *     <!-- hosted -->…<!-- /hosted -->
 *
 * What a server's page says instead sits in one, which the build opens:
 *
 *     <!-- server …  /server -->
 */

/** `html` as a server serves it. Throws on marks that are not a start and
 * its own end, one part after another: it would ship what it should have
 * dropped, or drop what follows it. */
export function serverHtml(html: string): string {
  let out = "";
  let open: string | undefined;
  let from = 0;
  // Any spelling, so that a misspelled mark is refused, not shipped.
  for (
    const { 0: mark, index } of html.matchAll(
      /<!--\s*\/?hosted\b[^>]*>|<!--\s*server\b|\/server\s*-->/gi,
    )
  ) {
    const starts = mark === "<!-- hosted -->" || mark === "<!-- server";
    const closes = open === "<!-- hosted -->"
      ? "<!-- /hosted -->"
      : open === "<!-- server"
      ? "/server -->"
      : undefined;
    if (closes === undefined ? !starts : mark !== closes) {
      throw new Error(`unmatched ${mark} in the page, at ${index}`);
    }
    if (open !== "<!-- hosted -->") out += html.slice(from, index);
    open = starts ? mark : undefined;
    from = index + mark.length;
  }
  if (open !== undefined) throw new Error(`unmatched ${open} in the page`);
  return out + html.slice(from);
}

/** JupyterLab's plugins that link to its own sites (Help, About), ask one
 * for news, or open a file from any address. */
const JUPYTER_OTHER_HOSTS = [
  "@jupyterlab/apputils-extension:announcements",
  "@jupyterlab/filebrowser-extension:open-url",
  "@jupyterlab/help-extension:about",
  "@jupyterlab/help-extension:jupyter-forum",
  "@jupyterlab/help-extension:resources",
  "@jupyterlite/application-extension:about",
];

/** `config` (JupyterLite's jupyter-lite.json) with those plugins off. */
export function serverJupyterConfig(config: string): string {
  const site = JSON.parse(config);
  const data = site["jupyter-config-data"];
  data.disabledExtensions = [
    ...data.disabledExtensions,
    ...JUPYTER_OTHER_HOSTS,
  ];
  return JSON.stringify(site, null, 2) + "\n";
}

/** The link in the Trust Notebook dialog of Jupyter's `notebook:trust`, a
 * command its notebook plugin holds, so no plugin can be turned off for it. */
const TRUST_LINK =
  /\{href:"https:\/\/jupyter-server\.readthedocs\.io\/[^"]*",target:"_blank",rel:"noopener noreferrer"\}/g;

/** One of JupyterLite's scripts with that link as plain text, and how many
 * it had. */
export function withoutTrustLink(script: string): [string, number] {
  let links = 0;
  return [script.replace(TRUST_LINK, () => (links++, "{}")), links];
}

/** The other hosts `html` names in an attribute that links or loads: none,
 * on a server. Its policy is what stops a request. */
export function otherHosts(html: string): string[] {
  return [...html.matchAll(
    /\b(?:href|src|srcset|content|action|formaction|data|poster|ping)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
  )].flatMap(([, value]) =>
    value.match(/(?:\bhttps?:)?\/\/[^"'\s>,]+|\bmailto:[^"'\s>]+/gi) ?? []
  );
}
