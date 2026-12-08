# Benchmarks: native (Linux) sandbox startup

Measured 2026-12-08/09 on the `yurt` CLI release
`yurt-cli-playground-2026.12.08-16827b8` (kernel-v0.0.22, yurtos-kernel
16827b8c), against the previous CLI release
`yurt-cli-playground-2026.11.24-d1b6f29`. Every number below was measured; none
is projected. Browser startup is out of scope (the playground is not deployed
with this kernel).

## Environment

| Item      | Value                                                                                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mac       | `sysctl hw.model` = Mac16,3 (Apple M4), 32 GiB, macOS 27.2 (Darwin 27.2.0)                                                                                                                                                                                                                                   |
| colima    | 0.10.3, `default` profile: aarch64, 6 CPUs, 12 GiB, virtiofs, docker runtime (Docker 29.5.2)                                                                                                                                                                                                                 |
| Container | Ubuntu 24.04.5 LTS (arm64) with systemd as PID 1 (`/sbin/init`), `--privileged --cpus 2 --memory 7.5g`, kernel 6.8.0-117-generic. `--cpus 2` is a CFS quota, so `nproc` still prints 6                                                                                                                       |
| Package   | `yurt_0.1.3+playground.2026.12.08.16827b8_arm64.deb` and `yurt_0.1.3+playground.2026.11.24.d1b6f29_arm64.deb`, installed with `dpkg -i`, sha256 verified; one container per release, run one after the other (never at the same time)                                                                        |
| Images    | 12-08 column: `playground-image.yurtimg` from yurt-ports `playground-image-playground-2026.12.08-16827b8`, loaded with `yurt pull -t playground FILE` after its sha256 matched the release `.sha256`. 11-24 column: `desktop-playground-2026.11.24-d1b6f29` (sha256 b3e3b911...), via `yurt pull playground` |
| Other     | python 3.12.3 (container, used by the harness only), `curl` for `yurt pull`                                                                                                                                                                                                                                  |

## Method

- Harness: `scripts/bench/native_startup.py` (Python `perf_counter` around each
  `yurt` CLI call; N=10 runs per figure, 30 or 20 where marked). It reports the
  median and nearest-rank p90.
- Run as
  `N=10 python3 scripts/bench/native_startup.py cold create python fork snap mem`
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

Columns: the 12-08 CLI with the image published for it
(`playground-image.yurtimg` from yurt-ports
`playground-image-playground-2026.12.08-16827b8`, sha256 a256586c...); the 11-24
CLI with the 11-24 image; and, as a labelled footnote column, the 12-08 CLI with
the **11-24 image**, whose guest modules do not match the AOT set the 12-08 .deb
ships (an AOT miss, see below). The second and third columns were measured in
earlier sessions than the first.

| Benchmark                                                  |  n | 12-08 CLI, 12-08 image | 11-24 CLI, 11-24 image | 12-08 CLI, 11-24 image (AOT miss) |
| ---------------------------------------------------------- | -: | ---------------------: | ---------------------: | --------------------------------: |
| `yurt run playground /bin/true`, first run, no cache       | 10 |            1944 / 1998 |            3245 / 3264 |                       3174 / 3322 |
| same, daemon cold, cache warm                              | 10 |              894 / 916 |            2527 / 2561 |                         907 / 928 |
| same, warm                                                 | 30 |              661 / 669 |            2345 / 2404 |                       1079 / 1098 |
| create (`run -d`)                                          | 10 |              659 / 676 |            2257 / 2339 |                         718 / 721 |
| first `exec /bin/true` in a new sandbox                    | 10 |              6.4 / 6.6 |            12.1 / 13.8 |                         6.3 / 6.4 |
| create to first exec                                       | 10 |              666 / 682 |            2268 / 2353 |                         724 / 728 |
| `exec /bin/true` in a running sandbox                      | 30 |              6.0 / 6.2 |            10.5 / 11.0 |                         4.6 / 4.9 |
| `python3 -c pass`, warm                                    | 20 |            1083 / 1109 |            2968 / 3002 |                       1215 / 1223 |
| `python3 -c pass`, first run, no cache                     | 10 |            2518 / 2563 |            3918 / 3953 |                     21502 / 21869 |
| guest fork+exit+wait, per cycle (ms)                       | 10 |            14.7 / 15.8 |              6.6 / 6.8 |                       12.9 / 12.9 |
| same loop, native python3 in the container (ms, reference) | 10 |          0.144 / 0.146 |          0.137 / 0.139 |                     0.135 / 0.137 |
| RSS per idle sandbox, 1 sandbox (MiB)                      | 10 |            80.7 / 80.7 |          582.1 / 582.3 |                       81.8 / 81.8 |
| RSS per idle sandbox, 10 sandboxes (MiB each)              | 10 |            80.7 / 80.7 |          580.5 / 580.7 |                       81.8 / 81.8 |
| PSS per idle sandbox, 1 sandbox (MiB)                      | 10 |            79.2 / 79.3 |          580.6 / 580.8 |                       80.2 / 80.3 |
| PSS per idle sandbox, 10 sandboxes (MiB each)              | 10 |            45.5 / 45.5 |          548.5 / 548.7 |                       46.5 / 46.5 |
| snapshot build: `yurt commit` of a prepared sandbox        | 10 |          12740 / 12798 |          28951 / 29070 |                           not run |
| snapshot start: `yurt run SNAP /bin/true`                  | 20 |             692 / 1633 |            2416 / 3078 |                           not run |
| snapshot start: `yurt run SNAP python3 -c pass`            | 20 |            1045 / 1061 |            2943 / 3011 |                           not run |
| snapshot create to first exec (`run -d SNAP` + `exec`)     | 10 |              651 / 658 |            2307 / 2403 |                           not run |

The idle sandbox is `yurt run -d` on the playground image (its default shell).
`yurt-sandboxd` RSS did not grow measurably with the sandbox count.

### Snapshot start (the Viber PoC way)

The PoC (`viber/poc/control/server.py`, `prepare()`) makes a "clean snapshot" at
install time: it starts a sandbox from the base image, then `yurt commit`s it to
a new image; each later start is `yurt run <snapshot image>`. The default
`MOCK_START=run` does this; `MOCK_START=restore` uses `yurt checkpoint` instead,
which the PoC found slower. The benchmark does the same: `yurt run -d sp IMAGE`,
`yurt exec sp python3 -c "write a 1 MB file"`, `yurt commit sp snapN` (build
time, n=10), then `yurt run snapN /bin/true` and
`yurt run snapN python3 -c pass` (n=20 over the 10 snapshots) and `run -d` +
`exec`. On 12-08 the snapshot start is no faster than a start from the base
image (`/bin/true` 692 vs 661 ms). One of the 20 `/bin/true` starts took 1.6 s
(the p90 comes from that tail).

### AOT hit, 12-08 CLI with the 12-08 image

The 12-08 .deb ships 28 precompiled modules in `/usr/lib/yurt/aot`. With the
12-08 image and an empty `~/.yurt/state`, the first
`yurt run playground
python3 -c pass` took 2.4 s and created no compiled-module
directory: `~/.yurt/state/modules` held only `image-lowers/`, and `warm.log` did
not exist (no warm-up compile ran). With the 11-24 image, the same first run
took 21.5 s (median of 10), and a warm-up compile of `python3 -c pass` (18 s in
`warm.log`) wrote `modules/<hash>-m4`. So the 21.5 s was the guest being
compiled because the shipped AOT set did not match the image.

### Checkpoint and restore: not measurable with the released images

`yurt checkpoint` / `yurt restore` exist in both releases, but every attempt on
the published 11-24 playground image was refused, so there is no restore time.

- 12-08 CLI, 11-24 image:
  `UnsupportedCheckpointSeal: the module's checkpoint
  frames are not sealable ... rebuild it with a toolchain whose Asyncify list
  includes yurt.host_checkpoint (#5419)`.
  Same for `run --init` with `/bin/cat`, `/bin/sh` and `/sbin/init`.
- 11-24 CLI, 11-24 image:
  `kernel_snapshot failed: rc=-95: cannot capture the
  console: its termios is not the default`.
- Checkpoint was not retried with the 12-08 image.

## Observations

- With matching images, 12-08 against 11-24: warm `/bin/true` 661 vs 2345 ms,
  create 659 vs 2257 ms (3.4x), exec in a running sandbox 6.0 vs 10.5 ms,
  `python3 -c pass` warm 1083 vs 2968 ms, `python3` first run 2518 vs 3918 ms,
  idle RSS 81 vs 582 MiB (7.2x), PSS 45.5 vs 548.5 MiB at 10 sandboxes.
- A foreground `yurt run` costs about the same as create plus exec: the sandbox
  is torn down on exit (`/bin/true` warm 661 ms vs create-to-first-exec 666 ms).
- Fork is still slower than 11-24 with matching images: guest fork+exit+wait is
  14.7 ms per cycle (p90 15.8) on 12-08 against 6.6 ms (p90 6.8) on 11-24, 2.2x,
  and about 100x the same loop on native Linux (0.144 ms). It was not
  investigated further.
- Python first run is not a regression with matching images (2.5 s vs 3.9 s).
  The earlier 21.5 s figure was the AOT miss (12-08 CLI on the 11-24 image).
- Single container session per column, so session-to-session variance is not
  captured. In the 12-08 column, the exec-in-running figure (6.0 ms) is above
  the cross-image session's 4.6 ms, so about 1.5 ms of that spread is noise
  between sessions.
