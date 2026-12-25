/**
 * The self-hosted server's image (scripts/build-server-image.sh), run as a
 * user runs it: HTTPS, an access code, one allowed name on a private network,
 * and nothing in the container that can be written or that has a privilege.
 *
 * Run: `deno run --allow-all tests/server_image_e2e.ts IMAGE`; needs docker,
 * openssl and a browser. What the server's page and its settings do is
 * tests/server_page_e2e.ts's and tests/server_test.ts's.
 */
import { join } from "node:path";
import type { Request } from "playwright";
import { launchBrowser } from "../scripts/browser.ts";

const BOOT_MS = 180_000;
const NAME = `yurt-server-e2e-${crypto.randomUUID().slice(0, 8)}`;
const WEB = "web.corp.test";
const DOCS = "/usr/share/doc/yurt-server";

function expect(what: string, ok: boolean, got: unknown): void {
  if (!ok) throw new Error(`server image: ${what}; got ${JSON.stringify(got)}`);
  console.log(`ok: ${what}`);
}

async function run(command: string, ...args: string[]): Promise<string> {
  const { success, stdout, stderr } = await new Deno.Command(command, { args })
    .output();
  const text = new TextDecoder();
  if (!success) {
    throw new Error(`${command} ${args.join(" ")}: ${text.decode(stderr)}`);
  }
  return text.decode(stdout).trim();
}
const docker = (...args: string[]) => run("docker", ...args);

/** Docker's new interfaces get their IPv6 addresses when their links are up,
 * and Linux checks each for a second or two. A browser drops its downloads
 * (ERR_NETWORK_CHANGED) when one is ready, so none starts before the addresses
 * have stayed the same for 3 seconds. */
async function networkSettled(): Promise<void> {
  const started = Date.now();
  let since = started;
  let last = "";
  while (Date.now() - since < 3_000) {
    // Without the lifetimes, which count down.
    const now = (await run("ip", "-6", "addr", "show"))
      .replace(/^\s*valid_lft .*$/gm, "");
    if (now !== last || / tentative/.test(now)) since = Date.now();
    last = now;
    if (Date.now() - started > 20_000) {
      throw new Error(`the network did not settle:\n${now}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** What the page said, for a check that fails. */
const said: string[] = [];
const waiting = new Set<Request>();
/** A request's address without its query, which can hold the relay's token. */
const address = (request: Request) => request.url().split("?")[0];

async function check(image: string, data: string): Promise<void> {
  await run(
    ..."openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost"
      .split(" ") as [string, ...string[]],
    "-keyout",
    `${data}/key.pem`,
    "-out",
    `${data}/cert.pem`,
  );
  const code = await docker("run", "--rm", image, "new-code");
  await Deno.writeTextFile(`${data}/code`, `${code}\n`);
  for (const file of ["key.pem", "cert.pem", "code"]) {
    await Deno.chmod(`${data}/${file}`, 0o644);
  }

  await docker("network", "create", NAME);
  // Another web server on that network, under one name that is allowed and
  // one that is not.
  await docker(
    ..."run -d --entrypoint deno --network".split(" "),
    NAME,
    ...["--name", `${NAME}-web`, "--network-alias", WEB],
    ...["--network-alias", "other.corp.test", image],
    "eval",
    "Deno.serve({ port: 80 }, (r) => new Response('you asked ' + r.headers.get('host')))",
  );
  const origin = "https://localhost:8443";
  await docker(
    ..."run -d --read-only --cap-drop ALL --security-opt no-new-privileges -p 127.0.0.1:8443:8080"
      .split(" "),
    ...["--name", NAME, "--network", NAME, "-v", `${data}:/run/yurt:ro`],
    ...[
      `YURT_ORIGIN=${origin}`,
      "YURT_ACCESS_CODE_FILE=/run/yurt/code",
      "YURT_TLS_CERT=/run/yurt/cert.pem",
      "YURT_TLS_KEY=/run/yurt/key.pem",
      `YURT_RELAY_ALLOW=${WEB}`,
      `YURT_RELAY_PRIVATE_NAMES=${WEB}`,
      "YURT_RELAY_PRIVATE_NETS=" +
      await docker(
        "network",
        "inspect",
        "-f",
        "{{(index .IPAM.Config 0).Subnet}}",
        NAME,
      ),
    ].flatMap((setting) => ["-e", setting]),
    image,
  );

  await networkSettled();
  const browser = await launchBrowser({ args: ["--no-proxy-server"] });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    page.on("console", (message) => said.push(message.text()));
    page.on("pageerror", (error) => said.push(String(error)));
    page.on("request", (request) => waiting.add(request));
    page.on("requestfinished", (request) => waiting.delete(request));
    page.on("requestfailed", (request) => {
      waiting.delete(request);
      said.push(`${address(request)}: ${request.failure()?.errorText}`);
    });
    for (let tries = 0;; tries++) {
      try {
        await page.goto(origin);
        break;
      } catch (error) {
        if (tries === 30) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    await page.getByLabel("Access code").fill(code);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.locator("#sidebar").waitFor();
    // What the page says once it restored one; without, it boots the image.
    const snapshot = page.waitForEvent("console", {
      predicate: (message) =>
        /^\[snapshot\] \d+ bytes of kernel memory/.test(message.text()),
      timeout: BOOT_MS,
    });
    await page.goto(`${origin}/?start#shell`, {
      waitUntil: "domcontentloaded",
    });
    await snapshot;
    console.log("ok: the sandbox starts from the train's snapshot");
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll("#term .xterm-rows > div")]
          .some((row) => /\$\s*$/.test(row.textContent ?? "")),
      null,
      { timeout: BOOT_MS },
    );
    expect(
      "the page is isolated from other sites",
      await page.evaluate(() => globalThis.crossOriginIsolated),
      false,
    );
    const exec = (cmd: string) =>
      page.evaluate(
        (cmd) =>
          (globalThis as unknown as {
            yurt: { exec(cmd: string): Promise<{ stdout: string }> };
          }).yurt.exec(cmd).then(({ stdout }) => stdout.trim()),
        cmd,
      );
    const ran = await exec("uname -s; python3 -c 'print(6 * 7)'");
    expect("the sandbox runs a command", ran === "Linux\n42", ran);
    const toggle = page.getByTestId("network-toggle");
    await toggle.click();
    await toggle.filter({ hasText: "Network: on" }).waitFor();
    const curl = (host: string) =>
      exec(`curl -sS --max-time 20 http://${host}/ 2>&1`);
    const listed = await curl(WEB);
    expect(
      "it reaches the listed name",
      listed === `you asked ${WEB}`,
      listed,
    );
    const other = await curl("other.corp.test");
    expect(
      "and no other on the same network",
      other.includes("Could not resolve host"),
      other,
    );
    const record = (await docker("logs", NAME)).split("\n")
      .map((line) => JSON.parse(line));
    expect(
      "because its name is not listed",
      record.some(({ event, name, allowed }) =>
        event === "lookup" && name === "other.corp.test" && allowed === false
      ),
      record,
    );
  } catch (error) {
    const page = browser.contexts()[0]?.pages()[0];
    said.push(...[...waiting].map((r) => `${address(r)}: no answer yet`));
    said.push(await page?.locator("body").innerText().catch(String) ?? "");
    throw error;
  } finally {
    await browser.close();
  }
  await docker("stop", NAME);
  const exit = await docker("inspect", "-f", "{{.State.ExitCode}}", NAME);
  expect("it stops when it is told to", exit === "0", exit);

  // Read as the user the image runs as.
  const read = (file: string) =>
    docker(
      ..."run --rm --entrypoint deno".split(" "),
      image,
      "eval",
      `console.log(await Deno.readTextFile("${join(DOCS, file)}"))`,
    );
  const user = await docker(
    ..."run --rm --entrypoint deno".split(" "),
    image,
    "eval",
    "console.log(Deno.uid())",
  );
  expect("it runs as an ordinary user", user === "65532", user);
  const { train } = JSON.parse(await Deno.readTextFile("artifacts/pins.json"));
  const sources = await read("THIRD_PARTY_SOURCES.md");
  expect(
    "it holds the train's third-party notices and the licenses",
    sources.includes(`release train \`${train}\``) &&
      (await read("THIRD_PARTY_NOTICES.md")).includes(
        "# Third-party notices",
      ) &&
      (await read("LICENSE")).includes("Apache License") &&
      (await read("licenses/GPL-2.0-only-BusyBox.txt")).includes("GNU GENERAL"),
    sources.slice(0, 200),
  );
}

if (import.meta.main) {
  const [image] = Deno.args;
  if (image === undefined) throw new Error("usage: server_image_e2e.ts IMAGE");
  const data = await Deno.makeTempDir();
  await Deno.chmod(data, 0o755);
  let failed = true;
  try {
    await check(image, data);
    failed = false;
  } finally {
    if (failed) {
      console.log(said.join("\n"));
      console.log(await docker("logs", NAME).catch(String));
    }
    for (const name of [NAME, `${NAME}-web`]) {
      await docker("rm", "-f", name).catch(() => {});
    }
    await docker("network", "rm", NAME).catch(() => {});
    await Deno.remove(data, { recursive: true });
  }
}
