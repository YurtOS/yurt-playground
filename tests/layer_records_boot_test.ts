/**
 * A stored Python layer against the guest's own `pkg` in a booted slim
 * sandbox (#494). Removing the package the image ships stands for any pkg
 * run of the user's: it needs no repository, and changes pkg's records as
 * an install does. Without the pinned artifacts the tests skip.
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { bootAshSession, typeCommand } from "./ash_harness.ts";
import { SLIM_IMAGE_PATH } from "../src/boot.ts";
import { browserLayerStore, installWithLayer } from "../src/python_layer.ts";
import { INSTALLED_LIST_PATH } from "../src/installed_list.ts";
import type { LayerEntry } from "../src/stage.ts";

const entry = { mode: 0o644, uid: 0, gid: 0, mtime: 0 };
for (
  const [removed, applied] of [
    ["never", true],
    ["before the page's turn", false],
    ["between the install and the capture", false],
  ] as const
) {
  Deno.test({
    name: `a set member removed ${removed}: layer used ${applied}`,
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const session = await bootAshSession({ imagePath: SLIM_IMAGE_PATH });
      if (!session) return;
      const sh = (line: string) => typeCommand(session.term, line, 60_000);
      const remove = async () =>
        assertStringIncludes(
          await sh("sudo pkg remove ca-certificates"),
          "remove ca-certificates ",
        );
      const late = removed.startsWith("between");
      try {
        // Only looking is no change.
        const list = await sh("sudo pkg list");
        const release = list.match(/ca-certificates (\S+)/)![1];
        const key = `img/ca-certificates@${release}:${"0a".repeat(8)}`;
        if (removed.startsWith("before")) await remove();
        let captured: LayerEntry[] = [];
        const real = (await browserLayerStore())!;
        await real.drop();
        await installWithLayer<LayerEntry>({
          layer: {
            ...session.layer,
            capture: (touched) => captured = session.layer.capture(touched),
          },
          store: late ? real : {
            ...real,
            storedKey: () => Promise.resolve(key),
            get: () =>
              Promise.resolve([
                { type: "file", path: "/l", bytes: new Uint8Array(), ...entry },
              ]),
          },
          image: "img",
          pristine: true,
          liveKey: () => Promise.resolve(key),
          install: async (between) => {
            between.before();
            if (late) await remove();
            else await sh("sudo touch /usr/x");
            between.after();
            return key;
          },
          probe: () => Promise.resolve(true),
          progress: () => {},
        });
        assertEquals((await sh("ls /")).split(/\s+/).includes("l"), applied);
        assertEquals(await real.storedKey("img"), undefined);
        const listed = captured.some((e) => e.path === INSTALLED_LIST_PATH);
        assertEquals(listed, late);
      } finally {
        session.dispose();
      }
    },
  });
}
