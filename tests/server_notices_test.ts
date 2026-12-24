// The self-hosted server's image is published with server/'s third-party
// notices: they name the versions the image is built from.

import { assertEquals, assertStringIncludes } from "@std/assert";

const read = (path: string) =>
  Deno.readTextFile(new URL(`../${path}`, import.meta.url));

Deno.test("server notices: they name the image's Deno and the page's packages", async () => {
  const notices = await read("server/THIRD_PARTY_NOTICES.md");
  const bases = (await read("server/Dockerfile"))
    .match(/denoland\/deno:\S+@sha256:[0-9a-f]{64}/g)!;
  assertEquals([bases.length, new Set(bases).size], [2, 1]);
  const [name, version] = bases[0].match(/^[^@]*-([\d.]+)/)!;
  assertStringIncludes(notices, `\`${name}\``);
  assertStringIncludes(notices, `**Deno ${version}**`);
  // What the page's scripts are bundled with; the local agent's library is
  // not in the server's page.
  const bundled = [
    ...(await read("scripts/serve.ts")).matchAll(/"npm:(.+)@([\d.]+)"/g),
  ].filter(([, name]) => name !== "@litert-lm/core");
  assertEquals(bundled.length, 4);
  for (const [, name, version] of bundled) {
    assertStringIncludes(notices, `\`${name}\` ${version} `);
  }
});
