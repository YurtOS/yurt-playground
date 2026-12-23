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
  const { imports } = JSON.parse(await read("deno.json"));
  // Not in the server's page: the tests' browser and the local agent.
  const { playwright: _, "@litert-lm/core": __, ...page } = imports;
  let named = 0;
  for (const target of Object.values<string>(page)) {
    const [, name, version] = target.match(/^npm:(.+)@([^@]+)$/) ?? [];
    if (name === undefined) continue;
    assertStringIncludes(notices, `\`${name}\` ${version} `);
    named++;
  }
  assertEquals(named, 4);
});
