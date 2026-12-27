/** The Suspend/Resume notebook's sandbox: what is staged and how Python starts,
 * the same in the page's worker and in scripts/notebook-image.ts. */
import {
  type KernelHostInterface,
  s,
  type SandboxSealImage,
  type UserProcess,
} from "@yurt/kernel-host-interface-js";
import { stagedPath, stagedSystemPath } from "./notebook_stage.ts";
import { SEAL_HOME } from "./python_install.ts";
import { stageYurtimg, writeRamfsFile } from "./stage.ts";

const CELL_SERVER = "/usr/local/yurt/cell_server.py";

/** Stage the slim `image` and the verified python-seal `archive`'s library, or
 * without one the full `image`'s Python. */
export async function stageNotebook(
  mk: KernelHostInterface,
  image: Uint8Array,
  archive: Uint8Array | undefined,
  cellServer: Uint8Array,
): Promise<void> {
  await stageYurtimg(
    mk,
    image,
    new Map(),
    archive === undefined ? stagedPath : stagedSystemPath,
  );
  if (archive !== undefined) {
    const library = new Map<string, Uint8Array>();
    await stageYurtimg(
      mk,
      archive,
      library,
      (path) => path.startsWith(`${SEAL_HOME}/lib/`),
    );
    // Else Python only exits: a repository behind this page has such a one.
    if (library.size === 0) {
      throw new Error(
        "it has no standard library: this page needs a newer one than the package repository offers",
      );
    }
  }
  writeRamfsFile(mk, CELL_SERVER, cellServer);
}

/** Start the cell server; it says `ready` on its terminal. */
export function spawnNotebook(
  mk: KernelHostInterface,
  guest: Uint8Array,
  /** Python comes from a python-seal archive. */
  slim: boolean,
  tz: string,
): Promise<UserProcess> {
  return mk.spawnUserProcessWithArgsAsync(guest, [
    s("python3"),
    s(CELL_SERVER),
  ], {
    PYTHONHOME: slim ? SEAL_HOME : "/usr/local",
    // The staged stdlib has no __pycache__ and the ramfs is imaged on every
    // seal; compile at import rather than grow the image with .pyc files.
    PYTHONDONTWRITEBYTECODE: "1",
    HOME: "/root",
    PATH: "/usr/local/bin:/bin",
    TERM: "dumb",
    TZ: tz,
  });
}

/** Seal the sandbox of the running cell server. One that has exited seals too,
 * into an image nothing can resume: refused, so it replaces no good one. */
export async function sealNotebook(
  mk: KernelHostInterface,
  pid: number,
  deadlineMs: number,
): Promise<SandboxSealImage> {
  const image = await mk.sealSandbox({ deadlineMs });
  if (!image.processes.some((process) => process.pid === pid)) {
    throw new Error("Python has exited; restart the kernel");
  }
  return image;
}
