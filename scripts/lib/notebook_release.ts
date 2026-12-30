/**
 * The Suspend/Resume notebook's ready image (src/notebook_image.ts) as
 * scripts/release-snapshot.ts makes and checks it. Unlike a device's
 * snapshot, no page captures it: scripts/notebook-image.ts does, from the
 * python-seal release a page's guest `pkg` verified here first.
 */
import { join } from "node:path";
import {
  decodeNotebookImage,
  type NotebookImage,
} from "../../src/notebook_image.ts";
import {
  type Catalog,
  type Fetcher,
  fetchRelease,
  fetchWithProgress,
  loadCatalog,
  resolveSet,
  SetNotOffered,
} from "../../src/packages.ts";
import type {
  BuiltFrom,
  Pins,
  SnapshotIdentity,
  SnapshotPin,
} from "../../src/pins.ts";
import {
  LIVE_INDEX_TIMEOUT_MS,
  NO_COMPLETE_SET,
  recordedSeal,
  SEAL_PACKAGE,
  sealId,
} from "../../src/python_install.ts";
import { kernelRoot, servePageWithPins } from "../serve.ts";
import { cpuFeatures, featureProblem } from "./portable_wasm.ts";

const root = join(import.meta.dirname!, "../..");

/** The live index, checked as the page checks it; no answer in time is an
 * error, so a stalled host does not hang a train. */
export function checkedCatalog(
  timeoutMs = LIVE_INDEX_TIMEOUT_MS,
  fetcher: Fetcher = fetchWithProgress,
): Promise<Catalog> {
  const signal = AbortSignal.timeout(timeoutMs);
  return loadCatalog(
    (url, limit, onBytes) => fetcher(url, limit, onBytes, signal),
    undefined,
    true,
  );
}

/** The newest python-seal the live index offers, as `livePythonSet` answers
 * for the other kinds: null on a site without a slim image, NO_COMPLETE_SET
 * for none, undefined when the index cannot be had. */
export async function liveNotebookSet(
  pins: Pick<Pins, "browserImage">,
  load: () => Promise<Catalog> = () => checkedCatalog(),
): Promise<string | null | undefined> {
  if (pins.browserImage === undefined) return null;
  let catalog: Catalog;
  try {
    catalog = await load();
  } catch (error) {
    console.info("the live package index could not be had:", error);
    return undefined;
  }
  try {
    return sealId(resolveSet(catalog, [SEAL_PACKAGE])[0]);
  } catch (error) {
    if (error instanceof SetNotOffered) return NO_COMPLETE_SET;
    throw error;
  }
}

/** Whether the file at `path` is a whole notebook image made from `expected`.
 * Never throws for a bad file. */
export async function checkNotebookFile(
  path: string,
  expected: SnapshotIdentity & { pythonSet: string | null },
): Promise<
  | { ok: true; builtFrom: BuiltFrom; memoryBytes: number }
  | { ok: false; problem: string }
> {
  let image: NotebookImage & { builtFrom: BuiltFrom };
  try {
    image = await decodeNotebookImage(
      (await Deno.open(path)).readable,
      { builtFrom: expected },
    );
  } catch (error) {
    return {
      ok: false,
      problem: error instanceof Error ? error.message : String(error),
    };
  }
  const { builtFrom, image: { kernelMemory } } = image;
  // What a page keeps with the notebooks it suspends (sealedUnderNewerIndex).
  if (
    expected.pythonSet !== null && !Number.isInteger(builtFrom.indexVersion)
  ) {
    return { ok: false, problem: "it names no index_version" };
  }
  return { ok: true, builtFrom, memoryBytes: kernelMemory.byteLength };
}

type Started = {
  /** What a cell printed. */
  printed: string;
  /** `pkg`'s verification, as the page stored it (src/snapshot_store.ts). */
  verified?: { key: string; indexVersion: number };
  /** Why the page did not start from its ready image. */
  refused?: string;
};

/** Prints 6. NumPy comes with python-seal: the full image has none for it. */
const NUMPY_CELL = "import numpy; print(numpy.arange(4).sum())";
/** Then the CPU features the sandbox shows. */
const CPUINFO_CELL = "print(open('/proc/cpuinfo').read())";

/** Start the notebook's kernel on a page whose site has `pins`, and run a cell
 * in it. Throws the kernel's own reason when it does not start. */
async function startNotebook(pins: Record<string, unknown>): Promise<Started> {
  // Here, not at the top: tests import this module's checks.
  const { chromium } = await import("playwright");
  const server = servePageWithPins(pins);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(60_000);
    let refused: string | undefined;
    page.on("console", (message) => {
      const why = /not started from the ready image: ([^]*)/.exec(
        message.text(),
      );
      if (why !== null) refused = why[1];
    });
    // Any page of the site that starts nothing itself.
    await page.goto(`http://127.0.0.1:${server.addr.port}/unsupported.html`);
    const cell = pins.browserImage === undefined ? "print(6)" : NUMPY_CELL;
    const started = page.evaluate(async (code) => {
      const bridge = "/snapshot-bridge.js";
      const { startSnapshotKernel } = await import(bridge);
      const kernel = startSnapshotKernel();
      kernel.onStatus((text: string) => console.log(`status: ${text}`));
      await kernel.ready;
      const printed = await new Promise<string>((resolve, reject) => {
        let text = "";
        kernel.onError((why: string) => reject(new Error(why)));
        kernel.onMessage((
          { header, content }: {
            header: { msg_type: string };
            content: { text?: string; status?: string; evalue?: string };
          },
        ) => {
          if (header.msg_type === "stream") text += content.text;
          if (header.msg_type !== "execute_reply") return;
          if (content.status === "ok") resolve(text);
          else reject(new Error(`the cell failed: ${content.evalue}`));
        });
        kernel.send({
          header: {
            msg_id: "check",
            username: "",
            session: "check",
            msg_type: "execute_request",
            version: "5.3",
          },
          parent_header: {},
          metadata: {},
          content: {
            code,
            silent: false,
          },
        }, "shell");
      });
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("yurt-snapshot-demo", 1);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const verified = await new Promise<
        { key: string; indexVersion: number } | undefined
      >((resolve, reject) => {
        const get = db.transaction("images").objectStore("images")
          .get("notebook-verified-set");
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => reject(get.error);
      });
      return { printed, verified };
    }, `${cell}\n${CPUINFO_CELL}`);
    let timer: number | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("the notebook did not answer in 5 minutes")),
        5 * 60_000,
      );
    });
    try {
      return { ...await Promise.race([started, late]), refused };
    } finally {
      clearTimeout(timer);
      // Closing the browser rejects it; the timeout is the error to show.
      started.catch(() => {});
    }
  } finally {
    await browser.close();
    await server.shutdown();
  }
}

/** Make the image into public/snapshot/. The python-seal release `set` (what
 * {@link liveNotebookSet} answered) is first verified by `pkg` in a page that
 * starts cold from it; null: the full image's own Python. The page must be
 * bundled (scripts/serve.ts ensureBundle). */
export async function captureNotebook(
  pins: Record<string, unknown>,
  set: string | null,
): Promise<void> {
  // deno.json names the JS host scripts/notebook-image.ts runs on; the caller
  // checked the revision of kernelRoot().
  const host = join(root, "../yurtos-kernel");
  if (await Deno.realPath(kernelRoot()) !== await Deno.realPath(host)) {
    throw new Error(
      `the notebook image is made with the kernel checkout ${host}: YURT_KERNEL_ROOT must name it`,
    );
  }
  const { verified } = await startNotebook({
    ...pins,
    notebookSnapshot: undefined,
  });
  const args: string[] = [];
  const dir = await Deno.makeTempDir({ prefix: "yurt-notebook-" });
  try {
    if (set !== null) {
      const seal = verified && JSON.parse(verified.key)[0];
      if (seal !== set) {
        throw new Error(
          `the page verified ${seal}, and the index offered ${set}: run it again`,
        );
      }
      const release = recordedSeal(await checkedCatalog(), set);
      if (release === undefined) {
        throw new Error(`the index no longer offers ${set}: run it again`);
      }
      const archive = join(
        dir,
        `${SEAL_PACKAGE}-${release.version}-${release.build}.yurtpkg`,
      );
      await Deno.writeFile(archive, await fetchRelease(release));
      args.push(archive, String(verified!.indexVersion));
    }
    // A process of its own: the kernel's workers end with it.
    const { success } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "scripts/notebook-image.ts", ...args],
      cwd: root,
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    if (!success) throw new Error("scripts/notebook-image.ts failed");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** Throws unless a page that pins the image (its file is in public/snapshot/)
 * starts from it and runs a cell. */
export async function verifyNotebook(
  pin: SnapshotPin,
  pins: Record<string, unknown>,
  start: typeof startNotebook = startNotebook,
): Promise<void> {
  const { printed, refused, verified } = await start({
    ...pins,
    notebookSnapshot: pin,
  });
  const problem = refused !== undefined
    ? `the page did not start from it: ${refused}`
    // A page that pins none, or that starts cold, says nothing.
    : verified !== undefined
    ? "the page installed Python instead of starting from it"
    : printed.split("\n")[0].trim() !== "6"
    ? `a cell printed ${JSON.stringify(printed)}, not 6`
    : featureProblem(cpuFeatures(printed));
  if (problem !== undefined) {
    throw new Error(
      `the notebook image failed its checks; this run did not publish or pin it (if ${pin.release} is already published, every run reuses it: delete that release and its tag by hand if it is bad): ${problem}`,
    );
  }
}
