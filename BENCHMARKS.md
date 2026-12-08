# Benchmarks: native (Linux) sandbox startup

Measured 2026-12-08/09 on the `yurt` CLI release
`yurt-cli-playground-2026.12.08-16827b8` (kernel-v0.0.22, yurtos-kernel
16827b8c), against the previous CLI release
`yurt-cli-playground-2026.11.24-d1b6f29`. Every number below was measured; none
is projected. Browser startup is out of scope (the playground is not deployed
with this kernel).

## Environment

| Item      | Value                                                                                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mac       | `sysctl hw.model` = Mac16,3 (Apple M4), 32 GiB, macOS 27.2 (Darwin 27.2.0)                                                                                                                                                            |
| colima    | 0.10.3, `default` profile: aarch64, 6 CPUs, 12 GiB, virtiofs, docker runtime (Docker 29.5.2)                                                                                                                                          |
| Container | Ubuntu 24.04.5 LTS (arm64) with systemd as PID 1 (`/sbin/init`), `--privileged --cpus 2 --memory 7.5g`, kernel 6.8.0-117-generic. `--cpus 2` is a CFS quota, so `nproc` still prints 6                                                |
| Package   | `yurt_0.1.3+playground.2026.12.08.16827b8_arm64.deb` and `yurt_0.1.3+playground.2026.11.24.d1b6f29_arm64.deb`, installed with `dpkg -i`, sha256 verified; one container per release, run one after the other (never at the same time) |
| Image     | `yurt pull playground` in both containers: `desktop-playground-2026.11.24-d1b6f29` (sha256 b3e3b9116dd263f4...), the newest published image. Both releases ran the same image                                                         |
| Other     | python 3.12.3 (container, used by the harness only), `curl` for `yurt pull`                                                                                                                                                           |

## Method

- Harness: `scripts/bench/native_startup.py` (Python `perf_counter` around each
  `yurt` CLI call; N=10 runs per figure, 30 or 20 where marked). It reports the
  median and nearest-rank p90.
- Run as
  `N=10 python3 scripts/bench/native_startup.py cold create python fork mem`
  inside the container. Time is wall-clock of the whole CLI process, so it
  includes the CLI-to-daemon round trip and sandbox teardown for `yurt run`.
- Containers were created like this:
  `docker run -d --privileged --cpus 2 --memory 7.5g --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock <ubuntu-24.04+systemd+curl+python3> /sbin/init`
  then `dpkg -i yurt.deb` and `yurt pull playground`.
- Cache states (the module cache lives in `~/.yurt/state`; the AOT modules the
  .deb ships in `/usr/lib/yurt/aot` are never removed):
  - **first run, no cache**: daemon stopped and
    `~/.yurt/state/{artifacts,modules,sandboxes,...}` deleted before each run.
  - **daemon cold, cache warm**: only the daemon is stopped before each run.
  - **warm**: daemon up, caches populated.
- Commands: `yurt run playground /bin/true`; `yurt run -d --name N playground`
  then `yurt exec N /bin/true`; `yurt run playground python3 -c pass`; fork loop
  `python3 -c` in the guest (2000 x `os.fork()`, child `os._exit(0)`, parent
  `os.waitpid`, per-cycle time measured inside the guest); memory = RSS and PSS
  from `/proc/<pid>/smaps_rollup` of every `yurt-runtime-wasmtime` process (one
  per sandbox) divided by the sandbox count, 5 s after `yurt run -d`, 10 fresh
  trials for each of 1 and 10 sandboxes.
- The figures come from a single container session per release, not repeated
  across sessions, so run-to-run spread between sessions is not captured.

## Results (median / p90, milliseconds unless stated)

| Benchmark                                                            |  n | 2026.12.08-16827b8 | 2026.11.24-d1b6f29 |
| -------------------------------------------------------------------- | -: | -----------------: | -----------------: |
| `yurt run playground /bin/true`, first run, no cache                 | 10 |        3174 / 3322 |        3245 / 3264 |
| same, daemon cold, cache warm                                        | 10 |          908 / 928 |        2527 / 2561 |
| same, warm                                                           | 30 |        1079 / 1098 |        2345 / 2404 |
| create (`run -d`)                                                    | 10 |          718 / 721 |        2257 / 2339 |
| first `exec /bin/true` in a new sandbox                              | 10 |          6.3 / 6.4 |        12.1 / 13.8 |
| create to first exec (create + exec)                                 | 10 |          724 / 728 |        2268 / 2353 |
| `exec /bin/true` in a running sandbox                                | 30 |          4.6 / 4.9 |        10.5 / 11.0 |
| checkpoint + restore (seal, restore, run)                            |  - |     n/a, see below |     n/a, see below |
| `python3 -c pass`, warm                                              | 20 |        1215 / 1223 |        2968 / 3003 |
| `python3 -c pass`, first run, no cache                               | 10 |  **21502 / 21869** |        3918 / 3953 |
| guest fork+exit+wait, per cycle (microseconds)                       | 10 |  **12875 / 12935** |        6647 / 6754 |
| same loop, native python3 in the container (reference, microseconds) | 10 |          135 / 137 |          137 / 139 |
| RSS per idle sandbox, 1 sandbox (MiB)                                | 10 |        81.8 / 81.8 |      582.1 / 582.3 |
| RSS per idle sandbox, 10 sandboxes (MiB each)                        | 10 |        81.8 / 81.8 |      580.5 / 580.7 |
| PSS per idle sandbox, 1 sandbox (MiB)                                | 10 |        80.2 / 80.3 |      580.6 / 580.8 |
| PSS per idle sandbox, 10 sandboxes (MiB each)                        | 10 |        46.5 / 46.5 |      548.5 / 548.7 |

The idle sandbox is `yurt run -d` on the playground image (its default shell).
`yurt-sandboxd` RSS did not grow measurably with the sandbox count.

### Checkpoint and restore: not measurable with the released image

Both releases have `yurt checkpoint` / `yurt restore`, but every attempt on the
published playground image was refused, so there is no restore time.

- 2026.12.08:
  `checkpoint capture refused: seal the sandbox before the
  checkpoint capture: UnsupportedCheckpointSeal: the module's checkpoint
  frames are not sealable ... rebuild it with a toolchain whose Asyncify list
  includes yurt.host_checkpoint (#5419)`.
  Same for `run --init` with `/bin/cat`, `/bin/sh` and `/sbin/init`.
- 2026.11.24:
  `kernel_snapshot failed: rc=-95: cannot capture the console:
  its termios is not the default`.

Measure it again with an image whose guests are built with checkpoint support.

## Observations

- Create and exec are faster than 11-24: create 2257 to 718 ms (3.1x), exec 10.5
  to 4.6 ms, idle sandbox RSS 582 to 82 MiB (7.1x), and PSS drops to 46.5 MiB
  each at 10 sandboxes (shared pages).
- The `/bin/true` warm time (1079 ms) is higher than create-to-first-exec (724
  ms) because a foreground `yurt run` also tears the sandbox down (about 350 ms
  here). Warm runs were bimodal at first: min 723, median 1079.
- Regression 1: `python3 -c pass` with no module cache takes 21.5 s on 12-08
  against 3.9 s on 11-24. Warm it is 1.2 s against 3.0 s. The cause was not
  investigated. A first run on a user's machine hits this unless `yurt warm` has
  run (the .deb's postinstall message points at it).
- Regression 2: fork+exit+wait in the guest costs 12.9 ms per cycle, twice 11-24
  (6.6 ms) and about 95x the same loop on native Linux (0.135 ms).
- Single container session per release; the first-run cell (3.2 s on both) is
  dominated by compiling guest modules and is not specific to a release.
