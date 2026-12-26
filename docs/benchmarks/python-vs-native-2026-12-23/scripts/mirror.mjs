// Node script (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Serves a deployed playground from this machine, so that the network to the
// site is not in a timing: a page starts a Worker, and so asks for its script,
// for most programs. Every file is fetched once, kept, and sent with the
// site's own headers, except that all are cacheable for the four hours
// play.yurtos.com gives them (a deployment's own address gives none).
// Usage: node mirror.mjs SITE_ORIGIN PORT
import http from "node:http";

const [site, port] = process.argv.slice(2);
const files = new Map();
const load = async (path) => {
  const r = await fetch(new URL(path, site));
  const headers = Object.fromEntries(
    [...r.headers].filter(([k]) =>
      /^(content-type|content-security-policy|cross-origin-.*|etag)$/.test(k)
    ),
  );
  headers["cache-control"] = "public, max-age=14400, must-revalidate";
  return {
    status: r.status,
    headers,
    body: Buffer.from(await r.arrayBuffer()),
  };
};
http.createServer(async (req, res) => {
  try {
    if (!files.has(req.url)) files.set(req.url, load(req.url));
    const { status, headers, body } = await files.get(req.url);
    if (status >= 400) files.delete(req.url); // the next request asks again
    res.writeHead(status, { ...headers, "content-length": body.length });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch (e) {
    files.delete(req.url);
    console.error(req.url, e);
    res.writeHead(502).end();
  }
}).listen(Number(port), "127.0.0.1");
