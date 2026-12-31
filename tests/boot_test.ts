import { Buffer } from "node:buffer";
import { join } from "node:path";
import { assertEquals, assertRejects } from "@std/assert";
import { KernelHostInterface, METHOD } from "@yurt/kernel-host-interface-js";
import {
  bootPlayground,
  DEFAULT_ENV,
  fetchPlaygroundBytes,
  prepareSeal,
  TERMINAL_ENV,
} from "../src/boot.ts";
import { sealedFrom } from "../src/agent_session.ts";
import { chunkedLowerApi, IMAGE_LOWER_MOUNT_ID } from "../src/image_chunks.ts";
import { IMAGE_CHUNKS_DIR } from "../src/image_chunk_paths.ts";
import { loadPins } from "../src/pins.ts";
import {
  assertNoTouchFailure,
  bootAshSession,
  fetchViaHandler,
  memoryTerm,
  repoRoot,
  resolvePlaygroundArtifacts,
  typeCommand,
  waitFor,
} from "./ash_harness.ts";
import { ExecutionRegistry } from "../src/executions.ts";
import { buildExportLine, EXPORT_MAX_BYTES } from "../src/agent_api.ts";
import { probePython } from "../src/coordinator_start.ts";

Deno.test("the default PATH is Docker's, then the user's ~/.local/bin", () => {
  // With /usr/sbin, `useradd` is found (yurt-ports#505). `pip install --user`
  // puts its scripts in ~/.local/bin; only the terminal's shell reads the
  // profile that adds it, through ENV (yurt-ports#319).
  assertEquals(TERMINAL_ENV.ENV, "/etc/profile");
  assertEquals(DEFAULT_ENV.ENV, undefined);
  assertEquals(TERMINAL_ENV.PATH, DEFAULT_ENV.PATH);
  assertEquals(
    DEFAULT_ENV.PATH,
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" +
      ":/home/user/.local/bin",
  );
});

Deno.test("bootPlayground fails closed when the page is not isolated", async () => {
  let shown = "";
  try {
    await bootPlayground({
      isolated: false,
      fetchBytes: () => Promise.resolve(new Uint8Array()),
      show: (text: string) => {
        shown = text;
      },
      term: memoryTerm(),
    });
    throw new Error("expected bootPlayground to reject");
  } catch (error) {
    if (
      !(error instanceof Error) || error.message !== "not crossOriginIsolated"
    ) {
      throw error;
    }
  }
  assertEquals(shown, "need COOP/COEP");
});

Deno.test("fetchPlaygroundBytes retries pins.json after a failed load", async () => {
  const originalFetch = globalThis.fetch;
  const artifact = new Uint8Array();
  const pins = {
    kernelWasm: {
      repo: "test/repo",
      rev: "a".repeat(40),
      build: "test",
      path: "yurt_kernel.wasm",
      sha256:
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    image: {
      repo: "test/repo",
      rev: "b".repeat(40),
      build: "test",
      path: "playground.yurtimg",
      sha256:
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
  };
  let pinsRequests = 0;
  try {
    globalThis.fetch = (input) => {
      const url = String(input);
      if (url === "./pins.json") {
        pinsRequests++;
        return Promise.resolve(
          pinsRequests === 1
            ? new Response("temporary failure", { status: 503 })
            : new Response(JSON.stringify(pins), { status: 200 }),
        );
      }
      return Promise.resolve(new Response(artifact, { status: 200 }));
    };

    await assertRejects(() => fetchPlaygroundBytes("./yurt_kernel.wasm"));
    assertEquals(
      await fetchPlaygroundBytes("http://playground/yurt_kernel.wasm"),
      artifact,
    );
    assertEquals(pinsRequests, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test({
  name: "ash session: login, owners, redirects, and touch",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    const { term } = session;
    try {
      const hi = await typeCommand(term, "echo hi");
      if (!/^hi$/m.test(hi.replace(/\r/g, ""))) {
        throw new Error(`echo hi: ${JSON.stringify(hi)}`);
      }
      const uname = await typeCommand(term, "uname");
      if (!/^Linux$/m.test(uname.replace(/\r/g, ""))) {
        throw new Error(`uname: ${JSON.stringify(uname)}`);
      }
      const ls = await typeCommand(term, "ls");
      if (ls.includes("No such file") || ls.includes("Permission denied")) {
        throw new Error(`ls: ${JSON.stringify(ls)}`);
      }

      const id = await typeCommand(term, "id");
      if (
        !id.includes("uid=1000(user)") || !id.includes("gid=1000(user)")
      ) {
        throw new Error(`login id: ${JSON.stringify(id)}`);
      }
      const pwd = await typeCommand(term, "pwd");
      if (!pwd.includes("/home/user")) {
        throw new Error(`login pwd: ${JSON.stringify(pwd)}`);
      }

      const bin = await typeCommand(term, "ls -ld /bin");
      if (!/root\s+root.*\/bin/.test(bin.replace(/\r/g, ""))) {
        throw new Error(`ls -ld /bin: ${JSON.stringify(bin)}`);
      }
      const home = await typeCommand(term, "ls -ld /home");
      if (!/root\s+root.*\/home(?:\n|$)/.test(home.replace(/\r/g, ""))) {
        throw new Error(`ls -ld /home: ${JSON.stringify(home)}`);
      }
      const homeUser = await typeCommand(term, "ls -ld /home/user");
      if (!/user\s+user.*\/home\/user/.test(homeUser.replace(/\r/g, ""))) {
        throw new Error(`ls -ld /home/user: ${JSON.stringify(homeUser)}`);
      }

      // ash `>` and hidden names: `ls -l` omits dotfiles (Linux).
      await typeCommand(term, "echo xxx > visible");
      await typeCommand(term, "echo yyy > .hidden");
      const listing = await typeCommand(term, "ls -l");
      if (!/-rw-r--r--\s+1 user\s+user\s+4 .*visible/.test(listing)) {
        throw new Error(`ls -l missing visible: ${JSON.stringify(listing)}`);
      }
      if (listing.includes(".hidden")) {
        throw new Error(`ls -l showed hidden file: ${JSON.stringify(listing)}`);
      }
      const all = await typeCommand(term, "ls -la");
      if (!/-rw-r--r--\s+1 user\s+user\s+4 .*\.hidden/.test(all)) {
        throw new Error(`ls -la missing .hidden: ${JSON.stringify(all)}`);
      }
      const cats = await typeCommand(
        term,
        "cat visible; echo --; cat .hidden; echo ENDCAT",
      );
      if (!/xxx[\r\n]+--[\r\n]+yyy[\r\n]+ENDCAT/.test(cats)) {
        throw new Error(`redirect contents: ${JSON.stringify(cats)}`);
      }

      // Unqualified `touch` must exec /bin/touch. After other commands a
      // leftover wait errno used to print ECHILD; a second touch on the
      // created file is the existing-path stamp.
      // FEATURE_SH_STANDALONE=n: ash only finds applets that exist on PATH.
      for (const applet of ["date", "ps"]) {
        const which = await typeCommand(term, `command -v ${applet}`);
        if (!which.includes(`/bin/${applet}`)) {
          throw new Error(
            `${applet} must resolve on PATH: ${JSON.stringify(which)}`,
          );
        }
      }
      const date = await typeCommand(term, "date");
      if (date.includes("not found")) {
        throw new Error(`date: ${JSON.stringify(date)}`);
      }
      const ps = await typeCommand(term, "ps");
      if (ps.includes("not found")) {
        throw new Error(`ps: ${JSON.stringify(ps)}`);
      }

      const whichTouch = await typeCommand(term, "command -v touch");
      if (!whichTouch.includes("/bin/touch")) {
        throw new Error(
          `touch must resolve on PATH: ${JSON.stringify(whichTouch)}`,
        );
      }
      const touchOut = await typeCommand(term, "touch sss");
      assertNoTouchFailure(touchOut, "touch sss");
      const touched = await typeCommand(term, "ls -l sss");
      if (!/-rw-r--r--\s+1 user\s+user\s+0 .*sss/.test(touched)) {
        throw new Error(`touch did not create sss: ${JSON.stringify(touched)}`);
      }
      const retouch = await typeCommand(term, "touch sss");
      assertNoTouchFailure(retouch, "second touch sss");
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name: "over the image's chunks the page writes as root, the user's " +
    "processes run as the user (#498)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    if (!await resolvePlaygroundArtifacts()) return;
    const artifacts = join(repoRoot, "artifacts");
    const pin = (await loadPins(join(artifacts, "pins.json"))).browserImage
      ?.chunkIndex;
    const api = chunkedLowerApi();
    if (pin === undefined || api === undefined) {
      throw new Error("no pinned chunk index, or no chunked lower to read it");
    }
    const dir = join(artifacts, IMAGE_CHUNKS_DIR, pin);
    const digest = Uint8Array.from(Buffer.from(pin, "hex"));
    const lower = api.ChunkedImageLower.open({
      index: await Deno.readFile(join(dir, "index")),
      pin: digest,
      fetch: (name) => Deno.readFileSync(join(dir, "chunks", name)),
    });
    const term = memoryTerm();
    const session = await bootPlayground({
      isolated: true,
      fetchBytes: fetchViaHandler,
      show: () => {},
      term,
      imageLower: () =>
        Promise.resolve({
          hostState: {
            fsMounts: [api.imageLowerMount(IMAGE_LOWER_MOUNT_ID, lower)],
            imageLower: {
              mountId: IMAGE_LOWER_MOUNT_ID,
              digest,
              kind: api.IMAGE_LOWER_KIND_CHUNK_INDEX,
            },
          },
          lower,
        }),
    });
    try {
      // The staged image, which a failed chunk boot falls back to, has a seal.
      assertEquals(session.seal, undefined, "not booted over the chunks");
      // The shell picks its prompt from its own uid as it starts: "# " is
      // root's.
      await waitFor(
        () => /[$#] $/.test(term.output()),
        "the first prompt",
        60_000,
      );
      assertEquals(term.output().slice(-2), "$ ");
      const id = await typeCommand(term, "id -u");
      assertEquals(/^1000$/m.test(id.replace(/\r/g, "")), true, id);

      // The image has no /var/cache: the package directory's parents are
      // made here, which only root may.
      const path = "/var/cache/yurt-pkg/browser/staging/x";
      session.writeFiles!([{ path, bytes: new TextEncoder().encode("x") }]);
      const registry = new ExecutionRegistry(session.process!, session.signal!);
      const result = await registry.wait(
        await registry.spawn(`id -u; ls -ln ${path}`),
      );
      const [uid, listed] = result.stdout.split("\n");
      assertEquals(uid, "1000", result.stderr);
      assertEquals(
        /^-\S+\s+1\s+0\s+0\s+1\s/.test(listed),
        true,
        `${listed}${result.stderr}`,
      );
    } finally {
      session.dispose!();
    }
  },
});

Deno.test({
  name: "an exec's stdin staging file is swept from /tmp (#142)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    const registry = new ExecutionRegistry(session.process, session.signal);
    const exec = async (cmd: string, stdin?: string) =>
      await registry.wait(await registry.spawn(cmd, { stdin }));
    try {
      // Capture this exec's stdin path while the consumer is still running,
      // before its delayed sweep can remove any staging files.
      const result = await exec(
        "cat; printf '\\n'; printf '%s\\n' /tmp/.yurt-exec-*.in",
        "hello\n",
      );
      assertEquals("code" in result && result.code, 0, result.stderr);
      assertEquals(result.stdout.startsWith("hello\n"), true, result.stdout);
      const staged = result.stdout.split("\n").filter((line) =>
        /^\/tmp\/\.yurt-exec-[0-9a-f-]+\.in$/.test(line)
      );
      assertEquals(staged.length, 1, result.stdout);
      const stdinPath = staged[0];

      // Wait for this exact file to disappear. Sweeps for concurrent execs
      // may remove other entries from /tmp while each query runs.
      const deadline = Date.now() + 30_000;
      for (;;) {
        const exists = await exec(`[ -e ${stdinPath} ]`);
        assertEquals("code" in exists, true, exists.error);
        if ("code" in exists) {
          assertEquals(
            exists.code === 0 || exists.code === 1,
            true,
            exists.stderr,
          );
          if (exists.code === 1) break;
        }
        if (Date.now() > deadline) {
          throw new Error(`the stdin file was never swept: ${stdinPath}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name:
    "a finished exec holds no guest memory, past the ~110 a browser fits (yurtos-kernel#5417)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    if (!await resolvePlaygroundArtifacts()) return;
    // A child of its own: counting what a collection frees needs `gc`.
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-check",
        "--v8-flags=--expose-gc",
        "--allow-read",
        "--allow-write",
        "--allow-env",
        "--allow-net",
        "--allow-run",
        "tests/exec_retention_probe.ts",
        "150",
      ],
      cwd: repoRoot,
    }).output();
    const out = new TextDecoder().decode(stdout);
    assertEquals(code, 0, `${out}\n${new TextDecoder().decode(stderr)}`);
    const { baseline, afterOne, afterMany, fork } = JSON.parse(
      out.trim().split("\n").at(-1)!,
    );
    // The exec's result has been read: its process is gone, and so is
    // every reference to its memory, its sweep still pending or not.
    assertEquals(afterOne, baseline, out);
    // 150 execs later, as many guest memories as before them.
    assertEquals(afterMany, baseline, out);
    assertEquals(fork, "forked\n");
  },
});

Deno.test({
  name: "a second ash boot is a fresh sandbox",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const first = await bootAshSession();
    if (!first) return;
    try {
      await typeCommand(first.term, "echo leftover > /home/user/stale");
      const seen = await typeCommand(first.term, "ls /home/user/stale");
      if (!seen.includes("stale")) {
        throw new Error(`first boot missing stale: ${JSON.stringify(seen)}`);
      }
    } finally {
      first.stop();
    }

    const second = await bootAshSession();
    if (!second) return;
    try {
      const gone = await typeCommand(second.term, "ls /home/user/stale");
      if (!gone.includes("No such file")) {
        throw new Error(
          `reload reused the previous overlay: ${JSON.stringify(gone)}`,
        );
      }
    } finally {
      second.stop();
    }
  },
});

Deno.test({
  name: "exec'd commands and their staging sweeps are reaped (#148)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    const registry = new ExecutionRegistry(session.process, session.signal);
    const exec = async (cmd: string, stdin?: string) =>
      await registry.wait(await registry.spawn(cmd, { stdin }));
    // BusyBox ps: PID USER VSZ STAT COMMAND. A process is seen as Z for a
    // moment between its exit and its reaping -- a poll's own among
    // them -- so only a zombie still listed on the next poll is one.
    let lastZombies = new Set<string>();
    const zombies = (ps: string) => {
      const now = ps.split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter((fields) => fields[3]?.startsWith("Z"))
        .map((fields) => fields[0]);
      const stuck = now.filter((pid) => lastZombies.has(pid));
      lastZombies = new Set(now);
      return stuck;
    };
    try {
      for (
        const [cmd, stdin] of [
          ["echo hi | wc -c", undefined],
          ["true", undefined],
          ["cat", "hello\n"],
        ] as const
      ) {
        const result = await exec(cmd, stdin);
        assertEquals("code" in result && result.code, 0, cmd);
      }
      // Each exec's /tmp staging files are swept 5 s after the command
      // exits. Poll until those of the execs above are gone and no process
      // is left that names them, and fail on the first zombie seen on the
      // way.
      // Each poll stages files of its own, so the wait is for these tags,
      // not for an empty /tmp.
      const staged = async () =>
        (await exec("ls -a /tmp")).stdout.split("\n")
          .filter((name) => name.startsWith(".yurt-exec-"))
          .map((name) => name.slice(".yurt-exec-".length).split(".")[0]);
      // A prefix: BusyBox ps cuts the command at the line width.
      const tags = new Set((await staged()).map((tag) => tag.slice(0, 8)));
      const deadline = Date.now() + 30_000;
      for (;;) {
        const ps = (await exec("ps")).stdout;
        assertEquals(zombies(ps), [], ps);
        const left = [
          ...(await staged()).filter((tag) => tags.has(tag.slice(0, 8))),
          ...ps.split("\n").filter((line) =>
            [...tags].some((tag) => line.includes(`.yurt-exec-${tag}`))
          ),
        ];
        if (left.length === 0) break;
        if (Date.now() > deadline) {
          throw new Error(`the staging sweeps never finished: ${left}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      // Two looks after the sweeps: a zombie in both is one.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const ps = (await exec("ps")).stdout;
      assertEquals(zombies(ps), [], ps);
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name: "a command starts one program, and its staging files still go (#468)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    try {
      // Every program the page starts is a new pid, so the distance between
      // two commands' pids counts what was started from the first on.
      const run = async (line: string, stdin?: Uint8Array) => {
        const process = await session.process(line, {
          maxOutputBytes: 4096,
          stdin,
        });
        const status = await process.exited;
        const stdout = new TextDecoder().decode(process.takeStdout());
        return { pid: process.pid, status, stdout };
      };
      const first = await run("exec true");
      // At once: each command's output is its own.
      const outputs = await Promise.all(
        Array.from({ length: 4 }, (_, i) => run(`exec echo lane-${i}`)),
      );
      assertEquals(
        outputs.map(({ stdout }) => stdout),
        ["lane-0\n", "lane-1\n", "lane-2\n", "lane-3\n"],
      );
      const fed = await run("exec cat", new TextEncoder().encode("fed\n"));
      assertEquals(fed.stdout, "fed\n");
      await run("exec head -c 1048576 /dev/zero");
      const failed = await run("exec false");
      assertEquals(failed.status, { code: 1, coreDumped: false, signal: null });
      const killed = await session.process("exec sleep 1000", {
        maxOutputBytes: 64,
      });
      await session.signal(killed.pid, 9);
      await killed.exited.catch(() => {});

      // The sweeps come 5 s after each exit.
      await new Promise((resolve) => setTimeout(resolve, 7000));
      const last = await run("exec ls -a /tmp");
      const staged = last.stdout.split("\n")
        .filter((name) => name.startsWith(".yurt-exec-"))
        .map((name) => name.split(".").at(-1));
      assertEquals(staged, ["err", "out"], "only the listing's own files");
      assertEquals(last.pid - first.pid, 9, "nine commands, nine programs");
    } finally {
      session.dispose!();
    }
  },
});

Deno.test({
  name:
    "a timed-out pipeline is reported once no member is left, zombies included (yurt-sandbox#357)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    const registry = new ExecutionRegistry(session.process, session.signal);
    const exec = async (cmd: string, timeoutMs?: number) => {
      const id = await registry.spawn(cmd, { timeoutMs });
      return { id, result: await registry.wait(id) };
    };
    try {
      // Spinning members die after their leader, every time: the case the
      // kernel's lazy orphan release (yurtos-kernel#3002) left listed as
      // zombies until some later command's reap.
      for (let i = 0; i < 3; i++) {
        const { id, result } = await exec(
          "while :; do :; done | while :; do :; done",
          500,
        );
        assertEquals("signal" in result && result.signal, "SIGKILL");
        assertEquals(result.timedOut, true);
        const leader = id.split("-")[1];
        // Every process in the leader's group, by /proc: state, ppid,
        // pgrp follow the command name.
        const { result: left } = await exec(
          `for d in /proc/[0-9]*; do read -r s < "$d/stat" 2>/dev/null || continue; r=\${s##*) }; set -- $r; [ "$3" = ${leader} ] && echo "$s"; done; true`,
        );
        assertEquals(
          left.stdout,
          "",
          `round ${i}: the group outlived its kill`,
        );
      }
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name: "a failing reap does not change an exec's exit status (#148)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    // The reap is the host's nonblocking SYS_WAIT, which also reads the
    // wait status (#204); a failure there leaves runStartAsync's number.
    const syscall = KernelHostInterface.prototype.kernelSyscall;
    const warn = console.warn;
    const warned: string[] = [];
    KernelHostInterface.prototype.kernelSyscall = function (
      this: KernelHostInterface,
      methodId: number,
      ...rest: [number, Uint8Array, number]
    ) {
      if (methodId === METHOD.SYS_WAIT) {
        throw new Error("stubbed reap failure");
      }
      return syscall.call(this, methodId, ...rest);
    };
    console.warn = (...args: unknown[]) => warned.push(args.join(" "));
    try {
      const session = await bootAshSession();
      if (!session) return;
      const registry = new ExecutionRegistry(session.process, session.signal);
      try {
        for (const code of [0, 3]) {
          const result = await registry.wait(
            await registry.spawn(`exit ${code}`),
          );
          assertEquals("code" in result && result.code, code, result.error);
        }
        assertEquals(
          warned.some((line) => line.includes("stubbed reap failure")),
          true,
          "the stubbed reap was never called",
        );
      } finally {
        session.stop();
      }
    } finally {
      KernelHostInterface.prototype.kernelSyscall = syscall;
      console.warn = warn;
    }
  },
});

Deno.test({
  name: "exit at the prompt ends the shell cleanly; later keys go nowhere",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    try {
      await typeCommand(session.term, "echo ready");
      session.term.type("exit\n");
      await waitFor(
        () => session.shown() === "shell exited",
        `status after exit, shown=${JSON.stringify(session.shown())}`,
        20_000,
      );
      if (!session.term.output().includes("[the shell exited")) {
        throw new Error(
          `no exit notice in the terminal: ${
            JSON.stringify(session.term.output())
          }`,
        );
      }
      // A key after the shell is gone is dropped, not written to a closed
      // pty (which surfaced as "ptyMasterWrite failed: rc=-9").
      session.term.type("ls\n");
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (session.shown() !== "shell exited") {
        throw new Error(`status changed after a key: ${session.shown()}`);
      }
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name: "killing an exec ends the command and every child it started (#149)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    const registry = new ExecutionRegistry(session.process, session.signal);
    try {
      // A background pipeline and a foreground child, as the agent's Stop
      // meets them.
      const id = await registry.spawn(
        "sleep 120 | cat & sleep 120; echo finished",
      );
      // BusyBox ps: PID USER VSZ STAT COMMAND. Zombies are not running.
      const running = async () =>
        (await registry.wait(await registry.spawn("ps"))).stdout.split("\n")
          .filter((line) => {
            const [, , , stat, ...command] = line.trim().split(/\s+/);
            return stat !== undefined && !stat.startsWith("Z") &&
              /^(sleep 120|cat)$/.test(command.join(" "));
          });
      const deadline = Date.now() + 20_000;
      while ((await running()).length < 3) {
        if (Date.now() > deadline) {
          throw new Error(`the command never started: ${await running()}`);
        }
      }
      await registry.kill(id, "SIGKILL");
      const result = await registry.wait(id);
      assertEquals("signal" in result && result.signal, "SIGKILL");
      assertEquals(result.stdout, "");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assertEquals(await running(), []);
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name: "ash consumes Up-arrow as command history",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession({ requireArtifacts: true });
    if (!session) throw new Error("required ash session unexpectedly skipped");
    try {
      const marker = "__YURT_ARROW_HISTORY__";
      const before = session.term.output().length;
      session.term.type(`printf '${marker}\\n'\n`);
      await waitFor(
        () => {
          const added = session.term.output().slice(before).replace(/\r/g, "");
          return added.split("\n").filter((line) => line === marker).length >=
              1 &&
            /\$ $/.test(added);
        },
        "initial arrow-history command and prompt",
        60_000,
      );
      session.term.type("\x1b[A\n");
      await waitFor(
        () =>
          session.term.output().slice(before).split(/\r?\n/).filter((line) =>
            line === marker
          ).length >= 2,
        `replayed arrow-history command: ${
          JSON.stringify(session.term.output().slice(before))
        }`,
        60_000,
      );
    } finally {
      session.stop();
    }
  },
});

/// The slim base image has no python3 and the full one has it; both have a
/// BusyBox whose tar creates archives. On the pinned image the probe finds
/// python3 (so Jupyter launches as before) and Download home's line
/// archives the home with tar.
Deno.test({
  name:
    "the pinned image has python3 for the probe and a tar for Download home",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    try {
      assertEquals(await probePython(session.process), true);
      const registry = new ExecutionRegistry(session.process, session.signal);
      const archive = await registry.waitRaw(
        await registry.spawn(buildExportLine("/home", "user"), {
          maxOutputBytes: EXPORT_MAX_BYTES,
        }),
      );
      assertEquals("code" in archive && archive.code, 0);
      // gzip's magic, then a tar whose first member is the home itself.
      assertEquals([...archive.stdout.slice(0, 2)], [0x1f, 0x8b]);
      const tar = new Uint8Array(
        await new Response(
          new Blob([archive.stdout as BlobPart]).stream().pipeThrough(
            new DecompressionStream("gzip"),
          ),
        ).arrayBuffer(),
      );
      const firstName = new TextDecoder().decode(tar.slice(0, 100))
        .replace(/\0.*$/s, "");
      assertEquals(firstName, "user/");
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name:
    "a seal stops every guest process the page started and leaves the status alone",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    try {
      // A background job: its own process group, which killing the shell
      // does not reach.
      const before = session.term.output().length;
      session.term.type("sleep 1000 & printf '__B''G__\\n'\n");
      await waitFor(
        () => session.term.output().slice(before).includes("__BG__"),
        "the background job",
        60_000,
      );
      // An exec that finished, whose sweep is still seconds away, and one
      // still running.
      const finished = await session.process("exec true", {
        maxOutputBytes: 64,
      });
      await finished.exited;
      await session.process("exec sleep 1000", { maxOutputBytes: 64 });
      const image = await session.seal();
      assertEquals(image.processes.length, 0);
      assertEquals(session.shown() === "shell exited", false);
      await assertRejects(
        () => session.process("exec true", { maxOutputBytes: 64 }),
        Error,
        "being sealed",
      );
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name: "an exec that is starting when a seal begins is waited for and stopped",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (!session) return;
    try {
      // Not awaited: the execs are mid-spawn when the seal starts.
      const starting = Array.from(
        { length: 8 },
        () => session.process("exec sleep 1000", { maxOutputBytes: 64 }),
      );
      const image = await session.seal();
      assertEquals(image.processes.length, 0);
      // Each started (and was stopped by the seal), or was refused.
      await Promise.all(
        starting.map((p) => p.then((s) => s.exited).catch(() => {})),
      );
    } finally {
      session.stop();
    }
  },
});

Deno.test({
  name: "what the page does on its own leaves the waiting shell sealable",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    // The page's own reads and signals must not pass for calls of the login
    // shell: one drops the kernel's record of the shell's wait for a key, and
    // every seal is then refused until a key is typed.
    const attach = KernelHostInterface.prototype.attachHostPty;
    let host: KernelHostInterface | undefined;
    KernelHostInterface.prototype.attachHostPty = function (
      this: KernelHostInterface,
      pid: number,
    ) {
      host = this;
      return attach.call(this, pid);
    };
    try {
      const session = await bootAshSession();
      if (!session) return;
      try {
        await typeCommand(session.term, "echo ready");
        // The shell waits at its prompt, also again after a seal resumed it.
        const parked = () => new Promise((resolve) => setTimeout(resolve, 300));
        const sealed = async (after: string) => {
          await parked();
          await host!.sealSandbox({ deadlineMs: 3_000 }).catch((error) => {
            throw new Error(`no seal after ${after}: ${error.message}`);
          });
          await parked();
        };
        await sealed("a typed command");
        assertEquals(
          new TextDecoder().decode(await session.readFile("/etc/passwd"))
            .length > 0,
          true,
        );
        await sealed("the page read a file");
        assertEquals(await session.readFile("/no/such/file"), undefined);
        await sealed("the page looked for a missing file");
        const registry = new ExecutionRegistry(session.process, session.signal);
        const result = await registry.wait(await registry.spawn("echo out"));
        assertEquals(result.stdout, "out\n");
        await sealed("an exec's output was read");
        const id = await registry.spawn("exec sleep 120");
        await registry.kill(id, "SIGKILL");
        await registry.wait(id);
        await sealed("an exec was killed");
      } finally {
        session.stop();
      }
    } finally {
      KernelHostInterface.prototype.attachHostPty = attach;
    }
  },
});

/** A kernel host for prepareSeal: `pids` are alive until killed. */
function sealHost(pids: number[]) {
  const alive = new Set(pids);
  const killed: number[] = [];
  let looks = 0;
  return {
    alive,
    killed,
    get looks() {
      return looks;
    },
    listProcesses() {
      looks++;
      return [
        { pid: 0, state: "running" },
        ...[...alive].map((pid) => ({
          pid,
          state: "running",
        })),
      ];
    },
    killProcess(pid: number) {
      killed.push(pid);
      alive.delete(pid);
    },
  };
}

Deno.test("a seal waits for a spawn in flight and kills the process it starts", async () => {
  // Nothing alive at the first look, but a spawn in flight: its process
  // appears only after that look.
  const host = sealHost([]);
  let spawning = 1;
  const listed = host.listProcesses.bind(host);
  host.listProcesses = () => {
    const live = listed();
    if (host.looks === 1) {
      setTimeout(() => {
        host.alive.add(9);
        spawning = 0;
      }, 0);
    }
    return live;
  };
  await prepareSeal({
    host,
    spawning: () => spawning,
    cleanUp: () => Promise.resolve(0),
    pollMs: 5,
  });
  assertEquals(host.killed, [9]);
  assertEquals(host.alive.size, 0, "nothing alive when the seal goes on");
});

Deno.test("a seal fails when removing the exec files fails or does not finish", async () => {
  await assertRejects(
    () =>
      prepareSeal({
        host: sealHost([]),
        spawning: () => 0,
        cleanUp: () => Promise.resolve(1),
      }),
    Error,
    "removing the exec files exited 1",
  );
  await assertRejects(
    () =>
      prepareSeal({
        host: sealHost([]),
        spawning: () => 0,
        cleanUp: () => new Promise(() => {}),
        cleanUpMs: 50,
      }),
    Error,
    "removing the exec files did not finish",
  );
});

Deno.test("a seal's wait for the guest to stop is bounded, the shell's exit included", async () => {
  // A process that does not die, and a shell exit that never comes.
  const stubborn = sealHost([5]);
  stubborn.killProcess = () => {};
  await assertRejects(
    () =>
      prepareSeal({
        host: stubborn,
        spawning: () => 0,
        cleanUp: () => Promise.resolve(0),
        deadlineMs: 50,
        pollMs: 5,
      }),
    Error,
    "the guest did not stop: processes still alive: 5:running",
  );
  await assertRejects(
    () =>
      prepareSeal({
        host: sealHost([]),
        spawning: () => 0,
        afterSettled: () => new Promise(() => {}),
        cleanUp: () => Promise.resolve(0),
        deadlineMs: 50,
      }),
    Error,
    "the guest did not stop: every process is gone, but the login shell's exit was not seen",
  );
});

Deno.test("a seal's clean-up has its own budget, whatever the wait before it took", async () => {
  let cleaned = false;
  await prepareSeal({
    host: sealHost([]),
    spawning: () => 0,
    // The wait uses up its whole bound but for a hair.
    afterSettled: () => new Promise((resolve) => setTimeout(resolve, 40)),
    cleanUp: () =>
      new Promise((resolve) =>
        setTimeout(() => {
          cleaned = true;
          resolve(0);
        }, 30)
      ),
    deadlineMs: 50,
    cleanUpMs: 100,
  });
  assertEquals(cleaned, true);
});

Deno.test("a saved agent session says which snapshot it grew from; an older one, the tablet's", () => {
  assertEquals(
    sealedFrom({ memoryFile: "f", snapshotKind: "tablet" }),
    "tablet",
  );
  // The phone's snapshot (no Python) is gone: its seals are not resumed.
  assertEquals(
    sealedFrom({ memoryFile: "f", snapshotKind: "phone" }),
    undefined,
  );
  assertEquals(sealedFrom({ memoryFile: "f" }), "tablet");
  assertEquals(sealedFrom(undefined), "tablet");
  assertEquals(sealedFrom({ snapshotKind: "nonsense" }), undefined);
});
