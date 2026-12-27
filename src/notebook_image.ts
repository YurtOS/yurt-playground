/**
 * The ready notebook: the Suspend/Resume kernel's sandbox, sealed with its
 * Python running and waiting for a first cell. A first start restores it in
 * place of a cold boot. Made by scripts/notebook-image.ts. A zip of its own,
 * unlike src/sandbox_snapshot.ts's: those hold no process.
 */
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";
import type { BuiltFrom, Pins, SnapshotPin } from "./pins.ts";
import { replacer, reviver } from "./sandbox_snapshot.ts";
import {
  NOTEBOOK_FORMAT,
  notebookImageRefusal,
  pinnedNotebookImage,
  SnapshotMismatch,
} from "./snapshot_pin.ts";
import { writeZip, ZipStreamReader } from "./snapshot_zip.ts";

const MANIFEST = "notebook.json";
const MANIFEST_MAX = 8 << 20;

export type NotebookImage = {
  image: SandboxSealImage;
  /** The cell server's terminal and process. */
  pty: number;
  pid: number;
};

type Manifest = {
  format: number;
  builtFrom: BuiltFrom;
  pty: number;
  pid: number;
  /** The image; its memories and modules are entries of their own. */
  image: SandboxSealImage;
};

const NONE = new Uint8Array();

export function encodeNotebookImage(
  { image, pty, pid }: NotebookImage,
  builtFrom: BuiltFrom,
): Promise<Blob> {
  const manifest: Manifest = {
    format: NOTEBOOK_FORMAT,
    builtFrom,
    pty,
    pid,
    image: {
      ...image,
      kernelMemory: NONE,
      processes: image.processes.map((process) => ({
        ...process,
        memory: NONE,
        wasmBytes: NONE,
      })),
    },
  };
  const text = new TextEncoder().encode(JSON.stringify(manifest, replacer));
  if (text.byteLength > MANIFEST_MAX) {
    throw new Error(
      `the notebook image's manifest is ${text.byteLength} bytes`,
    );
  }
  return writeZip([
    { name: MANIFEST, bytes: text, deflate: true },
    { name: "kernel", bytes: image.kernelMemory, deflate: true },
    ...image.processes.flatMap(({ pid, wasmBytes, memory }) => [
      { name: `${pid}.wasm`, bytes: wasmBytes, deflate: true },
      { name: `${pid}.memory`, bytes: memory, deflate: true },
    ]),
  ]);
}

/** Read `body`, whose every part was checked against its sha256 in the page's
 * own pins: that is what the page trusts the image for. `pkg` verified its
 * Python's signatures when the image was made. */
export async function decodeNotebookImage(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  pin: Pick<SnapshotPin, "builtFrom">,
): Promise<NotebookImage & { builtFrom: BuiltFrom }> {
  const reader = body.getReader();
  const zip = new ZipStreamReader(reader);
  const entry = async (name: string) => {
    const next = await zip.next();
    if (next?.name !== name) {
      throw new Error(`the notebook image holds ${next?.name}, not ${name}`);
    }
    return next;
  };
  const bytes = async (name: string) => {
    const next = await entry(name);
    const whole = new Uint8Array(next.size);
    await zip.read(next, (chunk, offset) => whole.set(chunk, offset));
    return whole;
  };
  try {
    const { format, builtFrom, image, pty, pid }: Manifest = JSON.parse(
      new TextDecoder().decode(
        await zip.readWhole(await entry(MANIFEST), MANIFEST_MAX),
      ),
      reviver,
    );
    const why = notebookImageRefusal({ format, builtFrom }, pin.builtFrom);
    if (why !== undefined) throw new SnapshotMismatch(why);
    image.kernelMemory = await bytes("kernel");
    for (const process of image.processes) {
      process.wasmBytes = await bytes(`${process.pid}.wasm`);
      process.memory = await bytes(`${process.pid}.memory`);
    }
    if (await zip.next() !== undefined) {
      throw new Error("the notebook image holds an entry too many");
    }
    await zip.finish();
    return { image, pty, pid, builtFrom };
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  }
}

/** Whether the page may start from the image `pins` name: `offered` says
 * whether the package index it read still offers a python-seal release (its
 * `sealId`), and `slim` whether this site runs one. */
export function usableNotebookImage(
  pins: Pins,
  slim: boolean,
  offered: (pythonSet: string) => boolean,
): SnapshotPin {
  const pin = pinnedNotebookImage(pins);
  const { pythonSet } = pin.builtFrom;
  if (slim ? pythonSet === null || !offered(pythonSet) : pythonSet !== null) {
    throw new SnapshotMismatch(
      `the package index does not offer its Python (${pythonSet})`,
    );
  }
  return pin;
}
