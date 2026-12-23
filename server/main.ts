/**
 * The self-hosted server's entry point (server/Dockerfile): serves the site
 * in dist/ on port 8080, set up by its environment (server/config.ts).
 *
 *   main.ts            the server
 *   main.ts new-code   an access code on stdout
 */
import { newCode, readSettings, SettingsError } from "./config.ts";
import { createLog } from "./log.ts";
import { createServer, recordIndex } from "./server.ts";

const PORT = 8080;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

async function serve(): Promise<void> {
  const settings = await readSettings(Deno.env.toObject());
  const log = createLog();
  const handler = await createServer(
    settings,
    new URL("../dist", import.meta.url).pathname,
    { log },
  );
  Deno.serve(
    { port: PORT, hostname: "0.0.0.0", ...settings.tls, onListen: () => {} },
    (request, { remoteAddr }) => handler(request, remoteAddr.hostname),
  );
  setInterval(() => log.flush(), MINUTE_MS);
  const dir = settings.packages?.from?.dir;
  if (dir !== undefined) {
    await recordIndex(log, dir);
    setInterval(
      () =>
        recordIndex(log, dir, true).catch(() =>
          log.write("package index", { error: "cannot be read" })
        ),
      DAY_MS,
    );
  }
  // A container's first process gets no default action for these.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    Deno.addSignalListener(signal, () => {
      log.flush(true);
      Deno.exit(0);
    });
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
