/**
 * The suspend/resume notebook kernel's guest half, on the JS host in Deno:
 * the sealable CPython runs `cell_server.py` over a raw pty, a cell that
 * prints primes is sealed mid-loop, the sandbox is torn down, and the restore
 * continues the loop at the next prime. Runs what the page runs: the pinned
 * slim image (scripts/install-pinned-artifacts.sh; skips without it unless
 * PLAYGROUND_REQUIRE_ARTIFACTS is set) and the python-seal the package
 * repository offers.
 */
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "node:path";
import {
  defaultHostState,
  KernelHostInterface,
  pumpPtyMaster,
  type UserProcess,
} from "@yurt/kernel-host-interface-js";
import {
  decodeNotebookImage,
  encodeNotebookImage,
} from "../src/notebook_image.ts";
import { loadPins } from "../src/pins.ts";
import { notebookIdentity } from "../src/snapshot_pin.ts";
import { fetchRelease, loadCatalog, resolveSet } from "../src/packages.ts";
import { SEAL_PACKAGE, SEAL_WASM_PATH } from "../src/python_install.ts";
import { splitGuestLine } from "../src/notebook_frames.ts";
import {
  sealNotebook,
  spawnNotebook,
  stageNotebook,
} from "../src/notebook_guest.ts";
import { interruptGroup } from "../src/notebook_interrupt.ts";
import { FrameSender } from "../src/notebook_send.ts";
import { leaderOf } from "../src/snapshot_store.ts";
import { posixTimeZone } from "../src/notebook_stage.ts";
import { readYurtimgFile } from "../src/stage.ts";
import { fetchViaHandler, repoRoot, waitFor } from "./ash_harness.ts";

const PRIMES = `import time
n, found = 1, 0
while True:
    n += 1
    if all(n % p for p in range(2, int(n ** 0.5) + 1)):
        found += 1
        print(f"prime #{found} = {n}", flush=True)
        time.sleep(0.1)
`;

/** The archive the page would run now, fetched once. */
let archive: Promise<Uint8Array> | undefined;
async function publishedPython(): Promise<Uint8Array> {
  const catalog = await loadCatalog(undefined, undefined, true);
  return await fetchRelease(resolveSet(catalog, [SEAL_PACKAGE])[0]);
}

/** The cell server booted on the JS host, past its "ready" frame. */
interface CellServer {
  kernel: Uint8Array;
  host: KernelHostInterface;
  pty: number;
  process: UserProcess;
  /** Everything the pty has printed; the pump appends to it. */
  out: string;
  stopPump: () => void;
}

/**
 * Stages the image, Python and `cell_server.py`, starts them on a raw pty, and
 * waits for "ready". Returns undefined when the blobs are absent,
 * which fails instead when PLAYGROUND_REQUIRE_ARTIFACTS is set.
 */
async function bootCellServer(): Promise<CellServer | undefined> {
  let kernel: Uint8Array;
  let image: Uint8Array;
  try {
    kernel = await fetchViaHandler("./yurt_kernel.wasm");
    image = await Deno.readFile(
      join(repoRoot, "artifacts/playground-slim.yurtimg"),
    );
  } catch (error) {
    if (Deno.env.get("PLAYGROUND_REQUIRE_ARTIFACTS")) {
      throw new Error("the notebook kernel test needs the blobs", {
        cause: error,
      });
    }
    console.log("skipped: needs the pinned blobs");
    return undefined;
  }
  archive ??= publishedPython().catch((error) => {
    archive = undefined;
    throw error;
  });
  const python = await archive;
  const host = await KernelHostInterface.load(kernel, defaultHostState());
  await stageNotebook(
    host,
    image,
    python,
    await Deno.readFile(join(repoRoot, "public/demo/cell_server.py")),
  );
  const process = await spawnNotebook(
    host,
    await readYurtimgFile(python, SEAL_WASM_PATH),
    true,
    "UTC0",
  );
  const pty = host.attachHostPty(process.pid);
  const booted: CellServer = {
    kernel,
    host,
    pty,
    process,
    out: "",
    stopPump: () => {},
  };
  booted.stopPump = pumpPtyMaster(host, pty, (bytes) => {
    booted.out += new TextDecoder().decode(bytes);
  });
  process.runStartAsync().catch(() => {});
  try {
    await waitFor(
      () => booted.out.includes('"ready"'),
      "the cell server",
      180_000,
    );
  } catch (error) {
    booted.stopPump();
    host.killProcess(process.pid, 9);
    host.dispose();
    throw error;
  }
  return booted;
}

Deno.test({
  name:
    "the notebook kernel's CPython seals mid-cell and resumes at the next prime",
  // Like the other tests that boot a host: the killed guest's exit and the
  // host's own timers settle after the test body, later on a slow runner.
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const booted = await bootCellServer();
    if (booted === undefined) return;
    const { kernel, host: mk, pty, process } = booted;
    const primes = () => (booted.out.match(/prime #/g) ?? []).length;
    mk.ptyMasterWrite(
      pty,
      new TextEncoder().encode(
        JSON.stringify({ t: "exec", code: PRIMES }) + "\n",
      ),
    );
    await waitFor(() => primes() >= 5, "five primes", 60_000);

    const sealed = await mk.sealSandbox({ deadlineMs: 20_000 });
    // Only the stdlib, NumPy, matplotlib and Jupyter's files are staged (87 MiB
    // of kernel memory): with the whole image the kernel's memory (the ramfs)
    // would be ~400 MB, copied on every seal.
    assert(sealed.kernelMemory.byteLength < 112 * 1024 * 1024);
    booted.stopPump();
    mk.killProcess(process.pid, 9);
    mk.dispose();
    const before = primes();
    const lastBefore = booted.out.match(/prime #(\d+) = (\d+)/g)?.at(-1);

    const restored = await KernelHostInterface.restore(
      kernel,
      sealed,
      defaultHostState(),
    );
    const [resumed] = restored.processes;
    const stopResumed = pumpPtyMaster(restored.host, pty, (bytes) => {
      booted.out += new TextDecoder().decode(bytes);
    });
    resumed.runStartAsync().catch(() => {});
    try {
      await waitFor(
        () => primes() >= before + 3,
        "primes after restore",
        60_000,
      );
    } finally {
      stopResumed();
      restored.host.killProcess(resumed.pid, 9);
      restored.host.dispose();
    }
    // The loop continued, not restarted: the numbering runs on from the seal.
    const all = [...booted.out.matchAll(/prime #(\d+) = (\d+)/g)].map((m) =>
      Number(m[1])
    );
    assertEquals(all, all.map((_, i) => i + 1));
    assert(
      lastBefore !== undefined &&
        booted.out.indexOf(lastBefore) === booted.out.lastIndexOf(lastBefore),
    );
  },
});

Deno.test({
  name:
    "a cell's shell command runs, and seals and resumes while it is running",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    const booted = await bootCellServer();
    if (booted === undefined) return;
    const { kernel, host: mk, pty, process } = booted;
    const send = (host: KernelHostInterface, code: string) =>
      host.ptyMasterWrite(
        pty,
        new TextEncoder().encode(JSON.stringify({ t: "exec", code }) + "\n"),
      );
    const cellsDone = (count: number) => () =>
      booted.out.includes(`{"t": "done", "count": ${count}}`);
    send(mk, "import subprocess\nsubprocess.run(['uname'], check=True)");
    await waitFor(cellsDone(1), "the uname cell", 30_000);
    assert(booted.out.includes("returncode=0"), booted.out);

    // What a command prints is the cell's output, once, and one that reads its
    // input does not take the next cell.
    send(mk, "subprocess.run('printf unended; cat', shell=True)");
    await waitFor(cellsDone(2), "the printf cell", 30_000);
    assertEquals(streamed(booted.out), "Linux\nunended");

    // An interrupt ends what the shell started too, not only the shell.
    const others = () =>
      mk.listProcesses().filter((p) =>
        p.pid !== process.pid && p.state !== "exited"
      ).length;
    send(mk, "subprocess.run('sleep 60 | cat', shell=True)");
    await waitFor(() => others() === 3, "the pipeline to start", 30_000);
    interruptGroup(mk, process.pid);
    await waitFor(cellsDone(3), "the interrupted cell", 30_000);
    assertEquals(errorFrames(booted.out).at(-1)?.ename, "KeyboardInterrupt");
    await waitFor(() => others() === 0, "the pipeline to end", 10_000);

    // os.system leaves the interrupt to its command, as in any Python.
    send(mk, "import os; os.system('sleep 60')");
    await waitFor(() => others() > 0, "os.system to start", 30_000);
    interruptGroup(mk, process.pid);
    await waitFor(cellsDone(4), "the os.system cell", 10_000);

    // Sealed with the shell and its sleep running under Python.
    send(
      mk,
      "subprocess.run('for i in 1 2 3; do echo tick $i; sleep 1; done', " +
        "shell=True, capture_output=True, text=True).stdout",
    );
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert(!cellsDone(5)(), "the command is still running");
    const sealed = await mk.sealSandbox({ deadlineMs: 20_000 });
    assert(sealed.processes.length > 1, "the command is in the image");
    // Copied on every seal: BusyBox adds about 8 MiB, the whole image ~400.
    assert(sealed.kernelMemory.byteLength < 112 * 1024 * 1024);
    booted.stopPump();
    mk.killProcess(process.pid, 9);
    mk.dispose();

    const restored = await KernelHostInterface.restore(
      kernel,
      sealed,
      defaultHostState(),
    );
    const stopResumed = pumpPtyMaster(restored.host, pty, (bytes) => {
      booted.out += new TextDecoder().decode(bytes);
    });
    for (const resumed of restored.processes) {
      resumed.runStartAsync().catch(() => {});
    }
    try {
      await waitFor(cellsDone(5), "the command after restore", 30_000);
      assert(
        booted.out.includes("'tick 1\\\\ntick 2\\\\ntick 3\\\\n'"),
        booted.out,
      );
    } finally {
      stopResumed();
      restored.host.killProcess(process.pid, 9);
      restored.host.dispose();
    }
  },
});

Deno.test({
  name: "a cell's rich result, display and magic reach the page",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    const booted = await bootCellServer();
    if (booted === undefined) return;
    const { host: mk, pty, process } = booted;
    const run = async (code: string) => {
      const from = booted.out.length;
      mk.ptyMasterWrite(
        pty,
        new TextEncoder().encode(JSON.stringify({ t: "exec", code }) + "\n"),
      );
      await waitFor(
        () => /"t": "done".*\n/.test(booted.out.slice(from)),
        "the cell's end",
        30_000,
      );
      return booted.out.slice(from);
    };
    try {
      const result = await run(
        "from IPython.display import HTML, clear_output, display\nHTML('<b>hi</b>')",
      );
      assert(result.includes('"text/html": "<b>hi</b>"'), result);
      const shown = await run(
        "h = display(HTML('1'), display_id=True); h.update(HTML('2')); clear_output()",
      );
      for (
        const type of ["display_data", "update_display_data", "clear_output"]
      ) {
        assert(shown.includes(`"t": "display", "type": "${type}"`), shown);
      }
      assert((await run("!uname")).includes("Linux"));
      const sealed = await mk.sealSandbox({ deadlineMs: 20_000 });
      assert(sealed.kernelMemory.byteLength < 96 * 1024 * 1024);
    } finally {
      booted.stopPump();
      mk.killProcess(process.pid, 9);
      mk.dispose();
    }
  },
});

/** What the frames in a pty transcript say the cells printed. */
function streamed(out: string): string {
  return out.split("\n").slice(0, -1)
    .map((line) => splitGuestLine(line, true).frame as { text?: string })
    .map((frame) => frame?.text ?? "").join("");
}

interface ErrorFrame {
  ename: string;
  traceback: string[];
}

/**
 * The error frames in a pty transcript, one JSON object per line. The pump
 * hands over chunks, not lines, so an unfinished trailing segment is ignored
 * until its "\n" arrives: parsing a partial frame throws, and inside waitFor's
 * predicate that fails the test instead of polling again. A malformed finished
 * line still throws.
 */
function errorFrames(out: string): Array<ErrorFrame> {
  const lines = out.split("\n");
  if (!out.endsWith("\n")) lines.pop();
  return lines.filter((line) => line.includes('"t": "error"'))
    .map((line) =>
      JSON.parse(line.slice(line.lastIndexOf("\x1e") + 1)) as ErrorFrame
    );
}

/** A guest error frame, spaced the way the guest's json.dumps writes it. */
function errorFrame(ename: string): string {
  return `{"t": "error", "ename": "${ename}", "evalue": "", "traceback": ["Traceback (most recent call last):\\n", "  File \\"<cell>\\", line 1, in <module>\\n", "${ename}\\n"]}`;
}

Deno.test({
  name: "errorFrames reads finished frames and leaves a partial tail alone",
  // Host timers from the surrounding boot tests settle whenever the runner
  // gets to them: on CI one completed inside the 0 ms test below and tripped
  // the leak check. Sanitizers off, like every other test in this file.
  sanitizeOps: false,
  sanitizeResources: false,
  fn() {
    const done = '{"t": "done", "count": 1}';
    const first = errorFrame("ZeroDivisionError");
    const second = errorFrame("SyntaxError");
    // The pump hands over chunks, not lines: the trailing segment is partway
    // into the next frame until its "\n" arrives, marker included. Parsing it
    // would throw inside waitFor's predicate and fail the test instead of
    // polling again.
    const tail = second.slice(0, second.indexOf('"ename"'));
    assertEquals(
      errorFrames(`${first}\n${done}\n${tail}`).map((f) => f.ename),
      ["ZeroDivisionError"],
    );
    // Once the line is complete, both frames are there.
    assertEquals(
      errorFrames(`${first}\n${done}\n${second}\n`).map((f) => f.ename),
      ["ZeroDivisionError", "SyntaxError"],
    );
  },
});

Deno.test({
  name: "errorFrames throws on a finished line that is not JSON",
  sanitizeOps: false, // foreign host timers, as above
  sanitizeResources: false,
  fn() {
    // A completed line that carries the marker but does not parse means the
    // guest broke the protocol; swallowing that would hide it.
    assertThrows(() => errorFrames('{"t": "error", "ename": \n'));
  },
});

/** Send `code` and return what the pty prints up to the cell's end. */
async function runCell(
  booted: CellServer,
  code: string,
  interrupted = false,
): Promise<string> {
  const from = booted.out.length;
  booted.host.ptyMasterWrite(
    booted.pty,
    new TextEncoder().encode(JSON.stringify({ t: "exec", code }) + "\n"),
  );
  if (interrupted) {
    await waitFor(() => booted.out.includes("tick", from), "a tick", 30_000);
    booted.host.killProcess(booted.process.pid, 2);
  }
  const done = () => /"t": "done".*\n/.test(booted.out.slice(from));
  await waitFor(done, "the cell's end", 60_000);
  return booted.out.slice(from);
}

/** Seal, dispose of the host, and return the image. */
async function takeImage(booted: CellServer) {
  const image = await booted.host.sealSandbox({ deadlineMs: 20_000 });
  booted.stopPump();
  booted.host.killProcess(booted.process.pid, 9);
  booted.host.dispose();
  return image;
}

async function restoreImage(
  booted: CellServer,
  image: Awaited<ReturnType<typeof takeImage>>,
): Promise<CellServer> {
  const restored = await KernelHostInterface.restore(
    booted.kernel,
    image,
    defaultHostState(),
  );
  const next: CellServer = {
    ...booted,
    host: restored.host,
    process: leaderOf(restored.processes, booted.process.pid),
  };
  next.stopPump = pumpPtyMaster(next.host, next.pty, (bytes) => {
    next.out += new TextDecoder().decode(bytes);
  });
  for (const process of restored.processes) {
    process.runStartAsync().catch(() => {});
  }
  return next;
}

function end(booted: CellServer): void {
  booted.stopPump();
  try {
    booted.host.killProcess(booted.process.pid, 9);
  } catch { /* gone with its host */ }
  booted.host.dispose();
}

Deno.test({
  name: "the notebook kernel's errors are the cell's, and an interrupt is one",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    const booted = await bootCellServer();
    if (booted === undefined) return;
    const error = async (code: string, interrupted = false) => {
      const frames = errorFrames(await runCell(booted, code, interrupted));
      assertEquals(frames.length, 1, code);
      const text = frames[0].traceback.join("\n")
        // deno-lint-ignore no-control-regex
        .replace(/\x1b\[[0-9;]*m/g, "");
      assert(!text.includes("cell_server.py"), text);
      return { ename: frames[0].ename, text };
    };
    try {
      const raised = await error("def f():\n    1 / 0\nf()\n");
      assertEquals(raised.ename, "ZeroDivisionError");
      assert(raised.text.includes("line 2, in f()"), raised.text);
      assertEquals((await error("1 +\n")).ename, "SyntaxError");
      const loop = "print('tick', flush=True)\nwhile True: ";
      for (
        const code of [
          `import time\n${loop}time.sleep(0.05)`,
          `import asyncio\n${loop}await asyncio.sleep(0.05)`,
          // Cut short in a write longer than the pty takes at once.
          `${loop}print('y' * 500_000)`,
        ]
      ) {
        const { ename } = await error(code, true);
        assert(/^(KeyboardInterrupt|CancelledError)$/.test(ename), ename);
      }
      // Code of the user's that IPython runs before the cell's own: it ends,
      // and the cell too.
      const hooked = [
        "def hook(info):",
        "    ip.events.unregister('pre_run_cell', hook)",
        "    print('tick', flush=True)",
        "    while True: pass",
        "ip = get_ipython()",
        "ip.events.register('pre_run_cell', hook)",
      ].join("\n");
      await runCell(booted, hooked);
      const out = await runCell(booted, "print('the cell' + ' ran')", true);
      assertEquals(errorFrames(out).at(-1)?.ename, "KeyboardInterrupt");
      assert(!out.includes("the cell ran"), out);
      // Between cells an interrupt is not for Python, whatever handler the
      // last cell left behind.
      for (const handler of ["SIG_IGN", "SIG_DFL"]) {
        await runCell(
          booted,
          `import signal; signal.signal(signal.SIGINT, signal.${handler})`,
        );
        booted.host.killProcess(booted.process.pid, 2);
        assertEquals((await error("1 / 0")).ename, "ZeroDivisionError");
      }
    } finally {
      end(booted);
    }
  },
});

Deno.test({
  name:
    "one interrupt ends an error that never prints, and a loop after an await",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    const booted = await bootCellServer();
    if (booted === undefined) return;
    const endless = "print('tick', flush=True)\n    while True: pass\n";
    try {
      await runCell(
        booted,
        `import asyncio
kept = "kept"
class Endless(Exception):
    def __init__(self, calls=1):
        self.calls = calls
    def __str__(self):
        self.calls -= 1
        if self.calls > 0: return ""
        ${endless.replace("\n", "\n    ")}
async def awaited():
    await asyncio.sleep(0)
    ${endless}
def hook(info):
    ip.events.unregister("pre_run_cell", hook)
    ${endless}
class Transformer:
    def visit(self, tree):
        ip.ast_transformers.clear()
        ${endless.replace("\n", "\n    ")}
ip = get_ipython()`,
      );
      for (
        const code of [
          "raise Endless",
          "raise Endless(2)",
          "await asyncio.sleep(0)\nraise Endless",
          "await asyncio.sleep(0)\nprint('tick', flush=True)\nwhile True: pass",
          "await awaited()",
          // Code of the user's that IPython runs before a cell with an await.
          "ip.events.register('pre_run_cell', hook)",
          "ip.ast_transformers.append(Transformer())",
        ]
      ) {
        let cell = code;
        if (code.startsWith("ip.")) {
          await runCell(booted, code);
          cell = "await asyncio.sleep(0)\nprint('the cell' + ' ran')";
        }
        const out = await runCell(booted, cell, true);
        assertEquals(errorFrames(out).at(-1)?.ename, "KeyboardInterrupt", code);
        assert(!out.includes("the cell ran"), out);
        // One between cells is for none, and what the cells made is kept.
        interruptGroup(booted.host, booted.process.pid);
        const next = "await asyncio.sleep(0.2)\nprint(kept)";
        assertEquals(streamed(await runCell(booted, next)), "kept\n", code);
      }
    } finally {
      end(booted);
    }
  },
});

Deno.test({
  name: "what a cell printed and finished while no page read it is not lost",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    let booted = await bootCellServer();
    if (booted === undefined) return;
    try {
      // More than the pty holds.
      const from = booted.out.length;
      booted.stopPump();
      booted.host.ptyMasterWrite(
        booted.pty,
        new TextEncoder().encode(
          JSON.stringify({
            t: "exec",
            code: "for i in range(2200): display({i: 'x' * 3000})\n'over'",
          }) + "\n",
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      booted = await restoreImage(booted, await takeImage(booted));
      const out = () => booted!.out.slice(from);
      await waitFor(() => /"t": "done".*\n/.test(out()), "the end", 120_000);
      const shown = [...out().matchAll(/"text\/plain": "\{(\d+):/g)];
      assertEquals(shown.map((m) => Number(m[1])), [...Array(2200).keys()]);
      assert(out().includes("'over'"));
    } finally {
      end(booted);
    }
  },
});

Deno.test({
  name:
    "a cell answers after output between cells, exit, and an await interrupted",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    const booted = await bootCellServer();
    if (booted === undefined) return;
    try {
      // More than zmq queues by default, all of it after its cell is done.
      await runCell(
        booted,
        `import asyncio, os, threading, time
def late():
    time.sleep(0.5)
    for i in range(3000):
        print(i, flush=True)
    os.write(next(fd for fd in range(3, 9) if os.isatty(fd)), b"all said\\n")
threading.Thread(target=late).start()`,
      );
      await waitFor(
        () => booted.out.includes("all said"),
        "the thread",
        120_000,
      );
      assertEquals(streamed(await runCell(booted, "print('next')")), "next\n");

      assert((await runCell(booted, "exit()")).includes('"SystemExit"'));
      assertEquals(
        streamed(await runCell(booted, "print('still')")),
        "still\n",
      );

      const started = Date.now();
      const waiting = runCell(booted, "await asyncio.sleep(40)");
      await new Promise((resolve) => setTimeout(resolve, 1000));
      interruptGroup(booted.host, booted.process.pid);
      assert((await waiting).includes('"error"'));
      assert(
        Date.now() - started < 20_000,
        "the interrupt waited for the cell",
      );

      // A dead one is not stored: it would replace the last good image.
      booted.host.ptyMasterWrite(
        booted.pty,
        new TextEncoder().encode('{"t": "exec", "code": "os._exit(3)"}\n'),
      );
      const { host, process: { pid } } = booted;
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await assertRejects(
        () => sealNotebook(host, pid, 20_000),
        Error,
        "Python has exited",
      );
    } finally {
      end(booted);
    }
  },
});

Deno.test({
  name: "an interrupted cell ends, stays small and can be suspended",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    const booted = await bootCellServer();
    if (booted === undefined) return;
    const { host, process: { pid } } = booted;
    const interrupted = async (
      code: string,
      afterMs: number,
      againMs = 100,
    ) => {
      const cell = runCell(booted, code);
      await new Promise((resolve) => setTimeout(resolve, afterMs));
      interruptGroup(host, pid);
      // An impatient reader's second one does not hide the first one's error.
      await new Promise((resolve) => setTimeout(resolve, againMs));
      interruptGroup(host, pid);
      assertEquals(errorFrames(await cell).length, 1, code);
      const image = await sealNotebook(host, pid, 20_000);
      return image.processes[0].memory.byteLength;
    };
    try {
      // The second one is where a thread of ipykernel's took the signal.
      for (let time = 0; time < 3; time++) {
        await interrupted("import asyncio; await asyncio.sleep(40)", 700);
      }
      // Interrupts inside a print, wherever they land in it.
      for (let time = 0; time < 5; time++) {
        await interrupted("while True: print('y')", 300 + 70 * time);
      }
      // Later ones too, wherever they land in what shows the first one.
      for (const again of [160, 220, 280, 400]) {
        await interrupted("while True: print('y')", 300, again);
      }
      // The error of a script that %run ran is not lost to it either.
      await runCell(
        booted,
        `open("/tmp/loop.py", "w").write("while True: print('y')")`,
      );
      for (const again of [100, 160]) {
        await interrupted("%run /tmp/loop.py", 500, again);
      }
      // Faster than the page reads: unbounded, this passes 1 GB.
      const bytes = await interrupted("while True: print('y' * 500_000)", 5000);
      assert(bytes < 200e6, `${bytes} bytes`);
      assertEquals(streamed(await runCell(booted, "print('next')")), "next\n");
    } finally {
      end(booted);
    }
  },
});

Deno.test({
  name: "a forked child's output waits for the page, as the cell's does",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    let booted = await bootCellServer();
    if (booted === undefined) return;
    try {
      // The child notes how much it has printed so far.
      const flood = `import os
if (child := os.fork()) == 0:
    try:
        for n in range(1, 10**9):
            print("y" * 500_000)
            open("/tmp/said", "w").write(str(n * 500_000))
    finally:
        os._exit(0)
_ = os.waitpid(child, 0)`;
      // Twice: a suspend and a resume in between change nothing.
      for (const suspend of [true, false]) {
        const cell = runCell(booted, flood);
        const start = booted.out.length;
        // More than a child may be ahead: it must go on as the page reads.
        await waitFor(
          () => booted!.out.length > start + 3e6,
          "output",
          30_000,
        );
        // The page stops reading.
        booted.stopPump();
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        interruptGroup(booted.host, booted.process.pid);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const { host, pty } = booted;
        const reading: CellServer = booted;
        const before = booted.out.length;
        booted.stopPump = pumpPtyMaster(host, pty, (bytes) => {
          reading.out += new TextDecoder().decode(bytes);
        });
        await cell;
        const said = Number(
          streamed(await runCell(booted, `print(open("/tmp/said").read())`)),
        );
        const waiting = said - (before - start);
        assert(waiting < 5e6, `${waiting} bytes were waiting for the page`);
        if (suspend) {
          booted = await restoreImage(booted, await takeImage(booted));
        }
      }
      assertEquals(streamed(await runCell(booted, "print('next')")), "next\n");
    } finally {
      end(booted);
    }
  },
});

Deno.test({
  name: "two readers who start from one image are not the same one",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    const first = await bootCellServer();
    if (first === undefined) return;
    await runCell(first, "import random, time");
    // Through the file a site serves (src/notebook_image.ts).
    const built = notebookIdentity(
      await loadPins(join(repoRoot, "artifacts/pins.json")),
    );
    const builtFrom = { ...built, pythonSet: null };
    const file = await encodeNotebookImage(
      { image: await takeImage(first), pty: first.pty, pid: first.process.pid },
      builtFrom,
    );
    const seen: string[] = [];
    for (let reader = 0; reader < 2; reader++) {
      const read = await decodeNotebookImage(file.stream(), { builtFrom });
      assertEquals([read.pty, read.pid], [first.pty, first.process.pid]);
      const booted = await restoreImage(first, read.image);
      try {
        const from = booted.out.length;
        booted.host.ptyMasterWrite(
          booted.pty,
          new TextEncoder().encode('{"t": "visitor", "tz": "IST-2"}\n'),
        );
        await waitFor(
          () => booted.out.includes('"ready"', from),
          "ready",
          30_000,
        );
        seen.push(streamed(await runCell(booted, "print(random.random())")));
        const zone = await runCell(booted, "print(time.tzname[0], len(In))");
        assertEquals(streamed(zone), "IST 4\n");
      } finally {
        end(booted);
      }
    }
    assert(seen[0] !== seen[1], seen.join());
  },
});

Deno.test({
  name: "a cell larger than the terminal's buffer runs, and so does the next",
  sanitizeOps: false, // as above
  sanitizeResources: false,
  async fn() {
    const booted = await bootCellServer();
    if (booted === undefined) return;
    const { host: mk, pty, process } = booted;
    const sender = new FrameSender();
    const send = (code: string) =>
      sender.send(mk, pty, { t: "exec", code }, () => false);
    try {
      await send(`s = "${"a\u00e9".repeat(200_000)}"\nprint(len(s))`);
      await waitFor(
        () => booted.out.includes('{"t": "done", "count": 1}'),
        "the large cell",
        30_000,
      );
      await send("print('next')");
      await waitFor(
        () => booted.out.includes('{"t": "done", "count": 2}'),
        "the cell after it",
        30_000,
      );
      assertEquals(streamed(booted.out), "400000\nnext\n");
      // An interrupt before the cell's code starts, which takes a while for a
      // large one, ends it as a later one does. And only it.
      for (const [index, after] of [0, 5, 20, 100].entries()) {
        const from = booted.out.length;
        await send(
          `s = "${"a".repeat(400_000)}"\nimport time\n` +
            "for i in range(200): time.sleep(0.05)\nprint('ran')",
        );
        await waitFor(
          () => booted.out.includes('{"t": "started"}', from),
          "the cell's start",
          30_000,
        );
        await new Promise((resolve) => setTimeout(resolve, after));
        interruptGroup(mk, process.pid);
        await waitFor(
          () => booted.out.includes(`{"t": "done", "count": ${3 + 2 * index}}`),
          "the interrupted cell",
          30_000,
        );
        const frames = errorFrames(booted.out.slice(from));
        assertEquals(frames.map((frame) => frame.ename), ["KeyboardInterrupt"]);
        assert(!frames[0].traceback.join().includes("cell_server.py"));
        await send("print('after')");
        await waitFor(
          () => booted.out.includes(`{"t": "done", "count": ${4 + 2 * index}}`),
          "the cell after it",
          30_000,
        );
        assertEquals(streamed(booted.out.slice(from)), "after\n");
      }
      // One for a cell whose code never starts does not reach the next cell.
      const bad = booted.out.length;
      await send(`s = "${"a".repeat(400_000)}"\n1 +`);
      await waitFor(
        () => booted.out.includes('{"t": "started"}', bad),
        "the start of the cell with a syntax error",
        30_000,
      );
      interruptGroup(mk, process.pid);
      await waitFor(
        () => /"t": "done".*\n/.test(booted.out.slice(bad)),
        "the end of the cell with a syntax error",
        30_000,
      );
      const last = booted.out.length;
      await send("print('last')");
      await waitFor(
        () => /"t": "done".*\n/.test(booted.out.slice(last)),
        "the last cell",
        30_000,
      );
      assertEquals(streamed(booted.out.slice(last)), "last\n");
      // A small cell is written at once: a seal has nothing to wait for.
      assertEquals([sender.busy, sender.longSends], [false, 6]);
      // A guest that is gone reads nothing; the write must not wait for it.
      mk.killProcess(process.pid, 9);
      await sender.send(mk, pty, { code: "a".repeat(400_000) }, () => true);
    } finally {
      booted.stopPump();
      mk.killProcess(process.pid, 9);
      mk.dispose();
    }
  },
});

Deno.test("the notebook's Python gets the reader's time zone", () => {
  assertEquals(posixTimeZone(0), "<+0000>-00:00");
  assertEquals(posixTimeZone(-120), "<+0200>-02:00");
  assertEquals(posixTimeZone(-330), "<+0530>-05:30");
  assertEquals(posixTimeZone(210), "<-0330>03:30");
});
