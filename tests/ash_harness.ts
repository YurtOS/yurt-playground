import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootPlayground,
  type PlaygroundSession,
  type PlaygroundTerm,
} from "../src/boot.ts";
import { handlePlaygroundRequest } from "../src/serve.ts";
import { loadPins, resolveArtifacts } from "../src/pins.ts";
import type { RelayOptions } from "../src/pkg_relay.ts";

export const repoRoot = join(fileURLToPath(import.meta.url), "../..");

export type MemoryTerm = PlaygroundTerm & {
  type: (data: string) => void;
  output: () => string;
};

export function memoryTerm(): MemoryTerm {
  let text = "";
  const dataHandlers: Array<(data: string) => void> = [];
  return {
    cols: 80,
    rows: 24,
    write(data: string | Uint8Array) {
      text += typeof data === "string" ? data : new TextDecoder().decode(data);
    },
    onData(handler: (data: string) => void) {
      dataHandlers.push(handler);
    },
    onResize() {},
    type(data: string) {
      for (const handler of dataHandlers) handler(data);
    },
    output: () => text,
  };
}

export async function fetchViaHandler(path: string): Promise<Uint8Array> {
  const url = path.startsWith("./") ? path.slice(1) : path;
  const res = await handlePlaygroundRequest(
    new Request(`http://playground${url}`),
  );
  if (!res.ok) {
    throw new Error(`fetch ${path} failed: ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function waitFor(
  pred: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

let markerSeq = 0;

/** Type a command and wait for a unique marker so a stale `$ ` cannot match. */
export async function typeCommand(
  term: MemoryTerm,
  command: string,
  timeoutMs = 10_000,
): Promise<string> {
  const marker = `__YURT_${++markerSeq}__`;
  const before = term.output().length;
  term.type(`${command}; echo ${marker}\n`);
  await waitFor(
    () => {
      const added = term.output().slice(before).replace(/\r/g, "");
      return added.split("\n").some((line) => line.trim() === marker) &&
        /\$ $/.test(added);
    },
    `marker ${marker} after ${JSON.stringify(command)} in ${
      JSON.stringify(term.output())
    }`,
    timeoutMs,
  );
  return term.output().slice(before);
}

export async function resolvePlaygroundArtifacts(
  requireArtifacts = false,
): Promise<boolean> {
  const artifactsDir = join(repoRoot, "artifacts");
  try {
    await resolveArtifacts({
      artifactsDir,
      pins: await loadPins(join(artifactsDir, "pins.json")),
      kernelRoot: Deno.env.get("YURT_KERNEL_ROOT") ??
        join(repoRoot, "../yurtos-kernel"),
      portsRoot: Deno.env.get("YURT_PORTS_ROOT"),
    });
    return true;
  } catch (error) {
    if (
      requireArtifacts || Deno.env.get("PLAYGROUND_REQUIRE_ARTIFACTS") === "1"
    ) {
      throw error;
    }
    console.log(
      `skipping ash session: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

export type AshSession = {
  term: MemoryTerm;
  shown: () => string;
  stop: () => void;
  /** Stop and free the sandbox, its relay with it. */
  dispose: () => void;
  /** What the page's `window.yurt.exec` runs over: an ExecutionRegistry
   * (src/executions.ts) takes these two. */
  process: NonNullable<PlaygroundSession["process"]>;
  signal: NonNullable<PlaygroundSession["signal"]>;
  seal: NonNullable<PlaygroundSession["seal"]>;
  save: NonNullable<PlaygroundSession["save"]>;
  terminals: NonNullable<PlaygroundSession["terminals"]>;
  /** The terminals a continued machine had beside the first, by id. */
  restoredTerms: Map<number, MemoryTerm>;
  readFile: NonNullable<PlaygroundSession["readFile"]>;
  /** Every "This Linux" remark the boot told the page, in order. */
  remarks: string[];
  refreshRemark: NonNullable<PlaygroundSession["refreshRemark"]>;
  /** The sandbox's Python layer operations (src/python_layer.ts). */
  layer: NonNullable<PlaygroundSession["layer"]>;
};

export type AshSessionOptions = {
  requireArtifacts?: boolean;
  /** Serve the guest's `pkg` from the host (src/pkg_relay.ts). */
  pkgRelay?: RelayOptions;
  /** The image to boot; the full one when absent. */
  imagePath?: string;
  /** A sandbox {@link AshSession.seal} returned, to start from. */
  saved?: Awaited<ReturnType<AshSession["seal"]>>;
  /** A machine {@link AshSession.save} returned, to continue. */
  loaded?: Awaited<ReturnType<AshSession["save"]>>;
};

export async function bootAshSession(
  options: AshSessionOptions = {},
): Promise<AshSession | undefined> {
  if (!await resolvePlaygroundArtifacts(options.requireArtifacts)) {
    return undefined;
  }
  const term = memoryTerm();
  let shown = "";
  const remarks: string[] = [];
  const restoredTerms = new Map<number, MemoryTerm>();
  const session = await bootPlayground({
    isolated: true,
    fetchBytes: fetchViaHandler,
    show: (text: string) => {
      shown = text;
    },
    term,
    linuxRemark: (remark) => remarks.push(remark),
    pkgRelay: options.pkgRelay,
    imagePath: options.imagePath,
    sealImage: () => options.loaded,
    restoredTerminal(id) {
      const term = memoryTerm();
      restoredTerms.set(id, term);
      return { term, closed: () => restoredTerms.delete(id) };
    },
    savedSession: options.saved === undefined ? undefined : async () => ({
      // A copy, as a read of the stored session is: the restore empties it.
      image: {
        ...options.saved!,
        kernelMemory: options.saved!.kernelMemory.slice(),
      },
      pty: 0,
      sealedAt: 0,
      kernelSha256: (await loadPins(join(repoRoot, "artifacts/pins.json")))
        .kernelWasm.sha256 as string,
    }),
  });
  await waitFor(
    () => /[$#]/.test(term.output()) || term.output().length > 0,
    `ash prompt, shown=${JSON.stringify(shown)} out=${
      JSON.stringify(term.output())
    }`,
  );
  if (
    session.process === undefined || session.signal === undefined ||
    session.seal === undefined
  ) {
    throw new Error("the in-tab session has no process/signal/seal");
  }
  return {
    term,
    shown: () => shown,
    stop: () => session.stop(),
    dispose: () => session.dispose!(),
    process: session.process,
    signal: session.signal,
    seal: session.seal,
    save: session.save!,
    restoredTerms,
    terminals: session.terminals!,
    readFile: session.readFile!,
    remarks,
    refreshRemark: session.refreshRemark!,
    layer: session.layer!,
  };
}

export function assertNoTouchFailure(output: string, label: string): void {
  if (
    output.includes("No child process") ||
    output.includes("Operation not permitted")
  ) {
    throw new Error(`${label} failed: ${JSON.stringify(output)}`);
  }
}
