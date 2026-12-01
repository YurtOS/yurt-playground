/**
 * Commands run on the sandbox's behalf by a driver (an agent, a test), as
 * processes of the page's own: `window.yurt.spawn/exec` (yurt-playground#79).
 *
 * Host-agnostic: a `Spawner` starts a shell line and hands back the process
 * (in-tab, the kernel host interface's `UserProcess`; natively, a session).
 * This module owns everything above that — the registry of executions and
 * their opaque ids, bounded output capture, stdin fed concurrently with
 * draining, the timeout that kills, and the "killed but still running"
 * state a CPU-bound guest can reach (yurtos-kernel#2811).
 */

/** How the process ended, as `waitpid(2)` reports it: exactly one of
 * `code` (`WIFEXITED`, the `WEXITSTATUS`) and `signal` (`WIFSIGNALED`, the
 * `WTERMSIG`) is set, whoever sent the signal. A signal death is never
 * folded into `code` 128+n -- that is a shell's convention, and a process
 * that handles SIGINT and exits 130 reports `code` 130. */
export type Exit = {
  /** The exit status, or null when a signal ended the process. */
  code: number | null;
  /** "SIGKILL" etc., or null on a normal exit. */
  signal: string | null;
  /** `WCOREDUMP`: the signal death left a core dump. */
  coreDumped: boolean;
  timedOut: boolean;
};

type Streams<T> = {
  stdout: T;
  stderr: T;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};
export type Output = Streams<string>;
/** The same with the bytes: what `fs.read` needs. */
export type RawOutput = Streams<Uint8Array>;

/** A SIGKILL went out (the deadline's, or a caller's) and the process has
 * not exited within the grace period. */
type StuckState = {
  timedOut: boolean;
  killAttempted: true;
  stillRunning: true;
};
export type Stuck = Output & StuckState;

/** What `wait` resolves to. `error` is set when the machinery failed
 * (the host could not signal or read), not the command. */
export type Result = ((Exit & Output) | Stuck) & { error?: string };

const EMPTY_RESULT: Result = {
  code: null,
  signal: null,
  coreDumped: false,
  timedOut: false,
  stdout: "",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
};
export type RawResult = (Exit & RawOutput) | (RawOutput & StuckState);

export type ExecOptions = {
  /** The command's standard input, then end-of-file. */
  stdin?: string | Uint8Array;
  timeoutMs?: number;
  /** Per stream; capture stops there and the flag says so. */
  maxOutputBytes?: number;
  /** Default: the login home. */
  cwd?: string;
  /** Merged over the login environment; a string sets (`""` included),
   * null removes. */
  env?: Record<string, string | null>;
};

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_ACTIVE_EXECUTIONS = 16;
export const RETENTION_MS = 10 * 60 * 1000;
/** After the kill, how long to wait for the exit before declaring `Stuck`. */
export const KILL_GRACE_MS = 2000;

/** The guest's wait status for a process: what `waitpid(2)` decodes. */
export type WaitStatus =
  | { code: number; signal: null; coreDumped: false }
  | { code: null; signal: number; coreDumped: boolean };

/** What a host gives back for a started shell line. */
export type SpawnedProcess = {
  pid: number;
  /** Resolves once the process is done: with its wait status, or, from a
   * host that reports only a number (the native session's `exitCode`),
   * that number -- which cannot tell a signal death from an exit, so the
   * registry falls back to what it sent (see `#ended`). */
  exited: Promise<WaitStatus | number>;
  /** Bytes produced since the last take, drained. */
  takeStdout(): Uint8Array;
  takeStderr(): Uint8Array;
  /** What the process has written so far, without draining: for the
   * report on one that is stuck. Optional; a host without it reports
   * what the takes had. May be asynchronous (a native host reads a
   * file). */
  peek?():
    | { stdout: Uint8Array; stderr: Uint8Array }
    | Promise<{ stdout: Uint8Array; stderr: Uint8Array }>;
};

/** Start `line` with `stdin` as its input (at end-of-file when absent),
 * capturing at most `maxOutputBytes` (+1, so the caller can tell a cut)
 * per stream. How the streams travel is the host's: the native session
 * attaches pipes and feeds stdin while output drains; the in-tab host
 * keeps host stdio per pid, so a forked child's output is grouped after
 * its parent's and host-fed stdin never reaches a pipeline element
 * (yurtos-kernel#2817) -- that adapter redirects all three streams
 * through guest files instead. */
export type Spawner = (
  line: string,
  io: { stdin?: Uint8Array; maxOutputBytes: number },
) => Promise<SpawnedProcess>;

export type ExecutionState = "running" | "exited" | "stuck";

export type ExecutionRecord = {
  id: string;
  state: ExecutionState;
  startedAt: number;
};

const encoder = new TextEncoder();

/** Quote for the guest shell. */
export function quoted(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** The shell line that runs `cmd` with the options applied: a working
 * directory, then `env` for the merge (BusyBox `env -u` removes), then the
 * command under its own `sh -c`. */
export function buildExecLine(cmd: string, opts: ExecOptions = {}): string {
  const parts: string[] = [];
  if (opts.cwd !== undefined) parts.push(`cd ${quoted(opts.cwd)} || exit 126;`);
  const env = Object.entries(opts.env ?? {});
  parts.push("exec");
  if (env.length > 0) {
    parts.push("env");
    for (const [key, value] of env) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`env: ${JSON.stringify(key)} is not a variable name`);
      }
      parts.push(value === null ? `-u ${key}` : quoted(`${key}=${value}`));
    }
  }
  parts.push("sh", "-c", quoted(cmd));
  return parts.join(" ");
}

/** Signal names the kill accepts, and their numbers (Linux). */
const SIGNALS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGTERM: 15,
};

/** The name of every Linux signal number below the real-time range. */
const SIGNAL_NAMES = [
  "",
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGILL",
  "SIGTRAP",
  "SIGABRT",
  "SIGBUS",
  "SIGFPE",
  "SIGKILL",
  "SIGUSR1",
  "SIGSEGV",
  "SIGUSR2",
  "SIGPIPE",
  "SIGALRM",
  "SIGTERM",
  "SIGSTKFLT",
  "SIGCHLD",
  "SIGCONT",
  "SIGSTOP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGURG",
  "SIGXCPU",
  "SIGXFSZ",
  "SIGVTALRM",
  "SIGPROF",
  "SIGWINCH",
  "SIGIO",
  "SIGPWR",
  "SIGSYS",
];
/** SIGRTMIN as the guest's C library sees it. The image is built against
 * musl, which keeps 32-34 for itself (`__libc_current_sigrtmin()` is 35 in
 * the guest SDK's libc.a; a guest python3 reports 35). glibc's 34 does not
 * apply: nothing in the image links glibc. */
const SIGRTMIN = 35;

/** A host's exit as a wait status: a bare number is an exit code (what
 * some hosts report, a signal death folded to 128+n among them). */
export function asWaitStatus(status: WaitStatus | number): WaitStatus {
  return typeof status === "number"
    ? { code: status, signal: null, coreDumped: false }
    : status;
}

/** "SIGTERM" for 15; a real-time signal as "SIGRTMIN+n", counted from the
 * guest libc's SIGRTMIN; the libc's reserved 32-34 as "SIG32".."SIG34". */
export function signalName(signal: number): string {
  if (signal > 0 && signal < SIGNAL_NAMES.length) return SIGNAL_NAMES[signal];
  if (signal >= SIGRTMIN && signal <= 64) {
    return signal === SIGRTMIN ? "SIGRTMIN" : `SIGRTMIN+${signal - SIGRTMIN}`;
  }
  return `SIG${signal}`;
}

export function signalNumber(signal: string): number {
  const name = signal.toUpperCase().startsWith("SIG")
    ? signal.toUpperCase()
    : `SIG${signal.toUpperCase()}`;
  const number = SIGNALS[name];
  if (number === undefined) throw new Error(`unknown signal ${signal}`);
  return number;
}

/** A capture that stops growing at its limit and remembers that it did. */
class BoundedCapture {
  #chunks: Uint8Array[] = [];
  #length = 0;
  truncated = false;
  constructor(readonly limit: number) {}
  get length(): number {
    return this.#length;
  }
  push(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    const room = this.limit - this.#length;
    if (room <= 0) {
      this.truncated = true;
      return;
    }
    if (bytes.byteLength > room) {
      this.#chunks.push(bytes.subarray(0, room));
      this.#length += room;
      this.truncated = true;
      return;
    }
    this.#chunks.push(bytes);
    this.#length += bytes.byteLength;
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.#length);
    let at = 0;
    for (const chunk of this.#chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  }
}

type Execution = {
  record: ExecutionRecord;
  process: SpawnedProcess;
  stdout: BoundedCapture;
  stderr: BoundedCapture;
  /** Settled once the drain has stopped and the outcome is known: an
   * exit, or the Stuck report. */
  done: Promise<Result>;
  /** The exit of a process that was reported stuck and then died. */
  late?: Result;
  /** The last signal sent (by the deadline or a caller): the report's
   * guess for a host that gives only a number (see `#ended`). */
  killed?: string;
  /** When SIGKILL went out: the grace period for the Stuck report runs
   * from here, and only from here -- a caller's TERM is the process's to
   * handle. */
  killedAt?: number;
  /** Every signal's delivery so far, settled when the signaller has: for
   * a SIGKILL, once the process's group is gone (see the signaller). */
  killing?: Promise<unknown>;
  /** The leader has exited: what is left is the kills' wait for its
   * group, and no further signal goes out (its pid may be reused). */
  leaderExited?: true;
  timedOut: boolean;
  /** When the result may be dropped from the registry. */
  expiresAt?: number;
  /** Whether a caller has read the result (then it goes at once). */
  read: boolean;
};

export class ExecutionRegistry {
  #executions = new Map<string, Execution>();
  #next = 1;
  #pollMs: number;
  /** What {@link abandon} rejects: every wait still running ends with its
   * reason. A set, not one promise every wait races: a race leaves a
   * reaction on each promise it is given, and on one that settles only when
   * the sandbox goes each stays for the sandbox's life. Each poll's left a
   * callback that closed over its run's scope, so every exec's process,
   * and the process's guest memory, stayed reachable; each execution's own
   * race kept its result. A browser fits about 110 guest memories, so the
   * 110th exec could start no process (yurtos-kernel#5417). */
  #waits = new Set<(why: Error) => void>();
  /** Set by {@link abandon}, with its reason: no run polls a dropped
   * kernel any more. */
  #abandoned: Error | undefined;
  /** Spawns in flight: counted against the limit before their process
   * exists, so concurrent calls cannot slip past it. */
  #starting = 0;

  constructor(
    private readonly spawner: Spawner,
    /** How to deliver a signal to a pid: a process of its own, so a
     * kill needs no shell of the user's. For SIGKILL it resolves once
     * every process it signalled is dead and reaped (or, on the in-tab
     * host, dead and reaped with the leader, whose exit waits for it), or
     * a bound of its own has passed. A killed execution is reported only
     * after that, so "killed" means no survivors, zombies included
     * (yurt-sandbox#357). */
    private readonly signaller: (pid: number, signal: number) => Promise<void>,
    options: { pollMs?: number } = {},
  ) {
    this.#pollMs = options.pollMs ?? 50;
  }

  /** `promise`, or the reason once {@link abandon} runs, whichever is
   * first. Nothing of the wait is kept once it settles. */
  #untilAbandoned<T>(promise: Promise<T>): Promise<T> {
    if (this.#abandoned !== undefined) {
      // Its own failure, if any, comes after the reason: seen, not raised.
      promise.catch(() => {});
      return Promise.reject(this.#abandoned);
    }
    return new Promise<T>((resolve, reject) => {
      this.#waits.add(reject);
      promise.then(resolve, reject).finally(() => this.#waits.delete(reject));
    });
  }

  list(): ExecutionRecord[] {
    this.#expire();
    return [...this.#executions.values()].map((e) => ({ ...e.record }));
  }

  active(): number {
    let n = this.#starting;
    for (const e of this.#executions.values()) {
      if (e.record.state !== "exited") n++;
    }
    return n;
  }

  async spawn(cmd: string, opts: ExecOptions = {}): Promise<string> {
    this.#expire();
    if (this.active() >= MAX_ACTIVE_EXECUTIONS) {
      throw new Error(
        `TooManyExecutions: ${MAX_ACTIVE_EXECUTIONS} are running or stuck`,
      );
    }
    const line = buildExecLine(cmd, opts);
    const stdin = opts.stdin === undefined
      ? undefined
      : typeof opts.stdin === "string"
      ? encoder.encode(opts.stdin)
      : opts.stdin;
    const limit = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#starting++;
    let process: SpawnedProcess;
    try {
      process = await this.spawner(line, { stdin, maxOutputBytes: limit });
    } finally {
      this.#starting--;
    }
    const id = `x${this.#next++}-${process.pid}`;
    const execution: Execution = {
      record: { id, state: "running", startedAt: Date.now() },
      process,
      stdout: new BoundedCapture(limit),
      stderr: new BoundedCapture(limit),
      done: Promise.resolve(EMPTY_RESULT),
      timedOut: false,
      read: false,
    };
    // In the map before the run starts: the run's first tick may kill
    // (a zero timeout), which looks the execution up by id.
    this.#executions.set(id, execution);
    execution.done = this.#untilAbandoned(this.#run(execution, opts))
      .catch((error) => {
        // A failure of the machinery (the signaller, the host), not of the
        // command: the execution is over as far as this registry can tell.
        this.#finish(execution);
        return {
          ...this.#output(execution),
          code: null,
          signal: null,
          coreDumped: false,
          timedOut: execution.timedOut,
          error: error instanceof Error ? error.message : String(error),
        };
      });
    return id;
  }

  async #run(execution: Execution, opts: ExecOptions): Promise<Result> {
    const { process, stdout, stderr } = execution;
    let exited = false;
    let status: WaitStatus | number = 0;
    const exit = process.exited.then((s) => {
      exited = true;
      status = s;
    }, () => {
      exited = true;
      status = -1;
    });
    const tick = new Tick();
    const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    while (!exited) {
      if (this.#abandoned !== undefined) {
        tick.cancel();
        throw this.#abandoned;
      }
      stdout.push(process.takeStdout());
      stderr.push(process.takeStderr());
      const now = Date.now();
      // The deadline sends SIGKILL once, whatever a caller sent before;
      // the grace period runs from that SIGKILL (a caller's own SIGKILL
      // starts it too).
      if (!execution.timedOut && now >= deadline) {
        execution.timedOut = true;
        await this.kill(execution.record.id, "SIGKILL");
        // The kill waits out the group, up to the grace period itself: a
        // leader that died meanwhile is an exit, not a moment of Stuck
        // (and a peek) before the exit replaces it.
        continue;
      }
      if (
        execution.killedAt !== undefined &&
        Date.now() >= execution.killedAt + KILL_GRACE_MS
      ) {
        execution.record.state = "stuck";
        const peeked = await process.peek?.();
        if (peeked !== undefined) {
          stdout.push(peeked.stdout.subarray(stdout.length));
          stderr.push(peeked.stderr.subarray(stderr.length));
        }
        const stuck: Stuck = {
          ...this.#output(execution),
          timedOut: execution.timedOut,
          killAttempted: true,
          stillRunning: true,
        };
        tick.cancel();
        // Keep watching: it may still die, and then it is an exit, which
        // `wait` reports from then on.
        exit.then(() => {
          stdout.push(process.takeStdout());
          stderr.push(process.takeStderr());
          this.#finish(execution);
          execution.late = {
            ...this.#output(execution),
            ...this.#ended(execution, status),
            timedOut: execution.timedOut,
          };
        });
        return stuck;
      }
      // An abandon ends the wait; the check at the top of the loop says so.
      await this.#untilAbandoned(Promise.race([exit, tick.wait(this.#pollMs)]))
        .catch(() => {});
    }
    tick.cancel();
    // The leader's exit is not the group's: a caller's kill may still be
    // seeing the rest of it out.
    execution.leaderExited = true;
    let seen: Promise<unknown> | undefined;
    while (seen !== execution.killing) {
      seen = execution.killing;
      await seen;
    }
    stdout.push(process.takeStdout());
    stderr.push(process.takeStderr());
    this.#finish(execution);
    return {
      ...this.#output(execution),
      ...this.#ended(execution, status),
      timedOut: execution.timedOut,
    };
  }

  /** How the process ended. A wait status is the guest's and is reported
   * as it is: a signal death is a `signal` whoever sent it, and an exit is
   * a `code` even after a signal of the caller's that a handler caught
   * (yurt-playground#204). A bare number is all some hosts report, and it
   * cannot tell the two apart: then a process that was signalled and did
   * not exit 0 is taken to have died of the last signal sent, and any
   * other is taken to have exited with the number. */
  #ended(
    execution: Execution,
    status: WaitStatus | number,
  ): Pick<Exit, "code" | "signal" | "coreDumped"> {
    if (typeof status !== "number") {
      return {
        code: status.code,
        signal: status.signal === null ? null : signalName(status.signal),
        coreDumped: status.coreDumped,
      };
    }
    if (execution.killed !== undefined && status !== 0) {
      return { code: null, signal: execution.killed, coreDumped: false };
    }
    return { code: status, signal: null, coreDumped: false };
  }

  #finish(execution: Execution): void {
    execution.record.state = "exited";
    execution.expiresAt = Date.now() + RETENTION_MS;
  }

  #output(execution: Execution): Output {
    const decoder = new TextDecoder();
    return {
      stdout: decoder.decode(execution.stdout.bytes()),
      stderr: decoder.decode(execution.stderr.bytes()),
      stdoutTruncated: execution.stdout.truncated,
      stderrTruncated: execution.stderr.truncated,
    };
  }

  #get(id: string): Execution {
    const execution = this.#executions.get(id);
    if (execution === undefined) throw new Error(`no execution ${id}`);
    return execution;
  }

  /** The sandbox these processes ran in is gone (src/coordinator_worker.ts
   * dropSandbox): every execution still waited on ends now, with `why`,
   * rather than with whatever its dead kernel answers. */
  abandon(why: string): void {
    this.#abandoned = new Error(why);
    for (const reject of this.#waits) reject(this.#abandoned);
    this.#waits.clear();
  }

  /** The outcome, once there is one. A result read once is released. A
   * process reported stuck that has since died reports its exit. */
  async wait(id: string): Promise<Result> {
    const execution = this.#get(id);
    const result = execution.late ?? await execution.done;
    const final = execution.late ?? result;
    // A Stuck report is not the result: the exit, if it ever comes, is,
    // and it is read once from then on.
    if (!("stillRunning" in final)) execution.read = true;
    if (execution.record.state === "exited") this.#executions.delete(id);
    return final;
  }

  /** The same, with the bytes: what `fs.read` needs. */
  async waitRaw(id: string): Promise<RawResult> {
    const execution = this.#get(id);
    const result = execution.late ?? await execution.done;
    if (!("stillRunning" in result)) execution.read = true;
    if (execution.record.state === "exited") this.#executions.delete(id);
    const raw: RawOutput = {
      stdout: execution.stdout.bytes(),
      stderr: execution.stderr.bytes(),
      stdoutTruncated: execution.stdout.truncated,
      stderrTruncated: execution.stderr.truncated,
    };
    if ("stillRunning" in result) {
      return {
        ...raw,
        timedOut: true,
        killAttempted: true,
        stillRunning: true,
      };
    }
    return {
      ...raw,
      code: result.code,
      signal: result.signal,
      coreDumped: result.coreDumped,
      timedOut: result.timedOut,
    };
  }

  async kill(id: string, signal = "SIGKILL"): Promise<void> {
    const execution = this.#get(id);
    if (execution.record.state === "exited" || execution.leaderExited) {
      return;
    }
    const number = signalNumber(signal);
    execution.killed = signal.toUpperCase().startsWith("SIG")
      ? signal.toUpperCase()
      : `SIG${signal.toUpperCase()}`;
    if (number === SIGNALS.SIGKILL) execution.killedAt ??= Date.now();
    const sent = this.signaller(execution.process.pid, number);
    // The run waits for every kill sent, but a failure is the caller's to
    // see.
    execution.killing = Promise.all([execution.killing, sent.catch(() => {})]);
    await sent;
  }

  #expire(): void {
    const now = Date.now();
    for (const [id, execution] of this.#executions) {
      if (
        execution.record.state === "exited" &&
        (execution.read || (execution.expiresAt ?? Infinity) <= now)
      ) {
        this.#executions.delete(id);
      }
    }
  }
}

/** A sleep that can be cut short, so a process exiting mid-poll leaves no
 * timer behind. */
class Tick {
  #timer: number | undefined;
  #resolve: (() => void) | undefined;
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.#resolve = resolve;
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        resolve();
      }, ms);
    });
  }
  cancel(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#resolve?.();
  }
}
