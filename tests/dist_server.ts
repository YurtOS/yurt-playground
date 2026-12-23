/** The built site, for the scenes that must see it as a host serves it. */
import { extname, join } from "node:path";

const distDir = new URL("../dist/", import.meta.url).pathname;

/** dist/ with its `_headers` applied: a path rule, then `  Name: value`
 * lines, or `  ! Name` to detach one set by an earlier rule. */
export async function distHandler(): Promise<
  (req: Request) => Promise<Response>
> {
  type Rule = { path: RegExp; ops: [string, string | null][] };
  const rules: Rule[] = [];
  const text = await Deno.readTextFile(join(distDir, "_headers"));
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    if (!line.startsWith(" ")) {
      // `*` is any rest of the path, `:name` one part of it.
      const path = line.replace(/:\w+/g, "[^/]+").replaceAll("*", ".*");
      rules.push({ path: new RegExp(`^${path}$`), ops: [] });
    } else if (line.trim().startsWith("!")) {
      rules.at(-1)!.ops.push([line.trim().slice(1).trim(), null]);
    } else {
      const [name, ...value] = line.trim().split(":");
      rules.at(-1)!.ops.push([name, value.join(":").trim()]);
    }
  }
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".gz": "application/gzip",
  };
  return async (req) => {
    let path = decodeURIComponent(new URL(req.url).pathname);
    if (path.endsWith("/")) path += "index.html";
    const headers = new Headers();
    for (const rule of rules) {
      if (!rule.path.test(path)) continue;
      for (const [name, value] of rule.ops) {
        if (value === null) headers.delete(name);
        else headers.append(name, value);
      }
    }
    if (path.split("/").includes("..")) {
      return new Response("not found", { status: 404, headers });
    }
    try {
      const file = await Deno.open(join(distDir, path));
      if (!(await file.stat()).isFile) {
        file.close();
        throw new Error("not a file");
      }
      headers.set(
        "content-type",
        types[extname(path)] ?? "application/octet-stream",
      );
      return new Response(file.readable, { headers });
    } catch {
      return new Response("not found", { status: 404, headers });
    }
  };
}
