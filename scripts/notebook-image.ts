#!/usr/bin/env -S deno run --allow-all
/**
 * notebook-image.ts -- make the Suspend/Resume notebook's ready image
 * (src/notebook_image.ts) from the pinned blobs in artifacts/, on the JS host in
 * Deno: stage and start the notebook's Python as the page does, seal it before
 * its first cell, write public/snapshot/notebook.seal.zip, and print its
 * `notebookSnapshot` entry for pins.json on stdout.
 *
 * Usage: deno run -A scripts/notebook-image.ts [python-seal.yurtpkg index_version]
 *
 * The archive is the python-seal release a page on the slim image runs, already
 * verified (`pkg install`) under that index_version: this script does not check
 * its signatures. Without one: the full image and public/demo/python3-seal.wasm, for a site that pins no
 * slim image.
 */
import { dirname, join } from "node:path";
import {
  defaultHostState,
  KernelHostInterface,
  pumpPtyMaster,
} from "@yurt/kernel-host-interface-js";
import { IMAGE_PART_BYTES, PYTHON_SEAL_NAME } from "../src/image_parts.ts";
import { sha256Hex } from "../src/integrity.ts";
import {
  sealNotebook,
  spawnNotebook,
  stageNotebook,
} from "../src/notebook_guest.ts";
import { encodeNotebookImage } from "../src/notebook_image.ts";
import { type BuiltFrom, loadPins, type SnapshotPin } from "../src/pins.ts";
import { SEAL_WASM_PATH, sealId } from "../src/python_install.ts";
import {
  NOTEBOOK_FORMAT,
  NOTEBOOK_IMAGE_NAME,
  notebookIdentity,
} from "../src/snapshot_pin.ts";
import { readYurtimgFile } from "../src/stage.ts";

const root = join(import.meta.dirname!, "..");
const read = (path: string) => Deno.readFile(join(root, path));

const [archivePath, index] = Deno.args;
const indexVersion = index === undefined ? undefined : Number(index);
const pins = await loadPins(join(root, "artifacts/pins.json"));
let archive: Uint8Array<ArrayBuffer> | undefined;
let pythonSet: string | null = null;
if (archivePath === undefined) {
  delete pins.browserImage;
} else {
  if (!Number.isInteger(indexVersion)) throw new Error("no index_version");
  archive = await Deno.readFile(archivePath);
  const release = /python-seal-(.+)-(yurt_\d+)\.yurtpkg$/.exec(archivePath);
  if (release === null) throw new Error(`${archivePath} names no release`);
  pythonSet = sealId({
    version: release[1],
    build: release[2],
    sha256: await sha256Hex(archive),
  });
}

const kernel = await read("artifacts/yurt_kernel.wasm");
if (await sha256Hex(kernel) !== pins.kernelWasm.sha256) {
  throw new Error("artifacts/yurt_kernel.wasm is not the pinned kernel");
}
const mk = await KernelHostInterface.load(kernel, defaultHostState());
await stageNotebook(
  mk,
  await read(
    `artifacts/playground${archive === undefined ? "" : "-slim"}.yurtimg`,
  ),
  archive,
  await read("public/demo/cell_server.py"),
);
const guest = archive === undefined
  ? await read(`public/${PYTHON_SEAL_NAME}`)
  : await readYurtimgFile(archive, SEAL_WASM_PATH);
const python = await spawnNotebook(mk, guest, archive !== undefined, "UTC0");
const pty = mk.attachHostPty(python.pid);
let said = "";
const stopPump = pumpPtyMaster(mk, pty, (bytes) => {
  said += new TextDecoder().decode(bytes);
});
let exited = false;
python.runStartAsync().catch(() => {}).finally(() => exited = true);
for (const end = Date.now() + 120_000; !said.includes('"ready"');) {
  if (exited || Date.now() > end) {
    throw new Error(`the notebook did not start: ${said.trim()}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}
stopPump();
const image = await sealNotebook(mk, python.pid, 20_000);

const builtFrom: BuiltFrom = {
  ...notebookIdentity(pins),
  pythonSet,
  ...(indexVersion === undefined ? {} : { indexVersion }),
};
const zip = await (await encodeNotebookImage(
  { image, pty, pid: python.pid },
  builtFrom,
)).bytes();
const out = join(root, "public", NOTEBOOK_IMAGE_NAME);
await Deno.mkdir(dirname(out), { recursive: true });
await Deno.writeFile(out, zip);
const parts: string[] = [];
for (let at = 0; at < zip.byteLength; at += IMAGE_PART_BYTES) {
  parts.push(await sha256Hex(zip.subarray(at, at + IMAGE_PART_BYTES)));
}
const pin: SnapshotPin = {
  releaseRepo: "YurtOS/yurt-playground",
  release: `snapshot-notebook-${"local"}`,
  format: NOTEBOOK_FORMAT,
  sha256: await sha256Hex(zip),
  size: zip.byteLength,
  parts: { bytes: IMAGE_PART_BYTES, sha256: parts },
  builtFrom,
  memoryBytes: image.kernelMemory.byteLength,
};
console.error(
  `${out}: ${(zip.byteLength / 1e6).toFixed(1)} MB; kernel memory ${
    (image.kernelMemory.byteLength / 1e6).toFixed(0)
  } MB`,
);
console.log(JSON.stringify({ notebookSnapshot: pin }, null, 2));
Deno.exit(0);
