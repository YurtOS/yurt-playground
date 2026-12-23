/**
 * The self-hosted server's entry point (server/Dockerfile): serves the site
 * in dist/ on port 8080, set up by its environment (server/config.ts).
 *
 *   main.ts            the server
 *   main.ts new-code   an access code on stdout
 */
import { newCode, readSettings, SettingsError } from "./config.ts";
import { createServer } from "./server.ts";

const PORT = 8080;

async function serve(): Promise<void> {
  const settings = await readSettings(Deno.env.toObject());
  const handler = await createServer(
    settings,
    new URL("../dist", import.meta.url).pathname,
  );
  Deno.serve({
    port: PORT,
    hostname: "0.0.0.0",
    ...settings.tls,
    onListen: () =>
      console.log(
        `serving ${settings.origin.origin} on port ${PORT}, ${
          settings.tls ? "https" : "http"
        }, ${settings.code === undefined ? "open to all" : "with a code"}${
          settings.image === undefined ? "" : ", with its own image"
        }`,
      ),
  }, handler);
  // A container's first process gets no default action for these.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    Deno.addSignalListener(signal, () => Deno.exit(0));
  }
}

try {
  if (Deno.args.length === 0) await serve();
  else if (Deno.args.join(" ") === "new-code") console.log(newCode());
  else throw new SettingsError("the only command is new-code");
} catch (error) {
  if (!(error instanceof SettingsError)) throw error;
  console.error(error.message);
  Deno.exit(2);
}
