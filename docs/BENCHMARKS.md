# Benchmarks

_Measured between 2026-10-29 and 2026-11-30. Every number has its own date,
train, hardware and command; nothing here is an average over time. Where a
number is older than the train `playground-2026.11.24-d1b6f29` (the one
`artifacts/pins.json` names), the row says so._

These are measurements on the machines named, not guarantees. They are not
compared with any other system: no row here was measured against Unikraft,
Unkernel, Firecracker or a container runtime. What does not work yet is in
[Known limits](KNOWN_LIMITS.md).

## In the browser

Time from opening the page (Start pressed at load) until the shell answers a
typed line, and until Jupyter answers. Cold is a fresh browser profile with
nothing cached; warm is a second load in the same profile. The page is served
from a local server, so the download itself is fast.

**Re-measured 2026-11-29**, train `playground-2026.11.24-d1b6f29`, on an Apple
M4 Mac with 32 GB, headless Playwright Chromium 140.0.7339.16 and WebKit 26.0.
Each row is the median of 5 runs, with the minimum-maximum range in brackets.
Before each run the 1-minute load average was 1.9-3.0 (the Mac's usual idle load
that day, with other background processes) and no `cargo` or `rustc` process was
running; the runner waited whenever one was. A second set of 5 desktop Chromium
runs later that day, with no build running at all, gave the same result: a cold
prompt in 4.46 s (3.97-4.69), warm 3.65 s, Jupyter 6.8 / 6.3 s. The earlier
2026-10-29 run below was about twice as fast; the cause is not yet known.

| Platform                       | Engine   | Time to a prompt, cold | Time to a prompt, warm | Jupyter ready, cold / warm         | Peak renderer memory, cold / warm           |
| ------------------------------ | -------- | ---------------------- | ---------------------- | ---------------------------------- | ------------------------------------------- |
| desktop                        | Chromium | 4.37 s (3.91-4.60)     | 3.55 s (3.50-4.06)     | 6.6 s (6.5-6.9) / 6.1 s (6.1-6.3)  | 1734 MiB (1697-1741) / 1879 MiB (1861-2186) |
| desktop                        | WebKit   | 3.82 s (3.53-4.13)     | 3.61 s (3.61-4.15)     | 9.0 s (9.0-9.8) / 9.1 s (9.0-12.7) | not measured                                |
| desktop, Go (`?env=go`)        | Chromium | 4.96 s (4.92-4.98)     | 4.37 s (4.37-4.38)     | none                               | 2102 MiB (2045-2130) / 2113 MiB (2058-2165) |
| tablet (iPad Pro 11 emulation) | Chromium | 3.31 s (3.24-3.48)     | 2.85 s (2.82-2.92)     | none                               | 874 MiB (867-960) / 1016 MiB (921-1072)     |
| phone (iPhone 13 emulation)    | Chromium | 3.29 s (3.23-3.31)     | 2.85 s (2.80-2.85)     | none                               | 895 MiB (850-1042) / 1041 MiB (1010-1053)   |

No run fell back to booting the image. These are slower than the earlier run
below on desktop and tablet. The snapshots have grown since (the desktop one
restores 601.6 MiB of kernel memory), and the earlier run's hardware was not
recorded, so the difference is not attributed to a cause here.

Reproduce, from a checkout of this repository with the pinned artifacts and
snapshots installed:

```sh
scripts/install-pinned-artifacts.sh
YURT_INSTALL_SNAPSHOT=1 scripts/install-pinned-artifacts.sh
deno run -A scripts/measure-boot.ts --device desktop --engine chromium --query start
# also: --device tablet | phone, --engine webkit, --query 'start&env=go'
```

**Earlier run, 2026-10-29** (phone rows 2026-11-17, when a phone started
restoring the tablet's snapshot), same script, headless, served locally, older
train; hardware not recorded:

| Platform                                        | Engine   | Time to a prompt, cold / warm | Jupyter ready |
| ----------------------------------------------- | -------- | ----------------------------- | ------------- |
| phone (iPhone 13)                               | Chromium | 3.59 s / 2.96 s               | none          |
| phone (iPhone 13)                               | WebKit   | 3.13 s / 2.82 s               | none          |
| tablet (iPad Pro 11, iPadOS landscape and mini) | Chromium | 1.48-1.52 s / 1.06-1.07 s     | none          |
| tablet (same three)                             | WebKit   | 1.11-1.15 s / 0.83-0.89 s     | none          |
| desktop                                         | Chromium | 1.88 s / 1.48 s               | 5.2 s / 4.4 s |
| desktop                                         | WebKit   | 1.78 s / 1.43 s               | 8.2 s / 7.9 s |

### First visit: bytes transferred

Dated 2026-11-24 to 2026-11-29, train `playground-2026.11.24-d1b6f29`. These are
the sizes of the pinned release files, not a re-measured network capture; later
visits load them from the browser's cache.

| Platform                  | Download                                                               |
| ------------------------- | ---------------------------------------------------------------------- |
| desktop                   | about 148 MB: a 145.8 MB snapshot (Python and Jupyter) plus the kernel |
| tablet / phone, home page | about 87 MB: an 85.1 MB snapshot plus the kernel                       |
| desktop, Go (`?env=go`)   | about 240 MB: a 237.8 MB snapshot plus the kernel                      |

The kernel is 9.5 MB as a file and 2.3 MB compressed on the wire. Reproduce with
the browser's network panel on a fresh profile, or read the sizes from
`artifacts/pins.json` and the release assets it names.

## Native (`yurt` CLI and desktop host)

These come from measurements made on the maintainers' machines and recorded in
the project's issue tracker, which is not public. Each row gives the date, the
build and the host. They are cited, not re-measured here.

### Sandbox create time

Measured 2026-11-24 on a Google Cloud `n2-standard-8` (Intel Cascade Lake, no
SHA extensions), Ubuntu 24.04, with the released `.deb` of train
`playground-2026.11.24-d1b6f29` (`yurt 0.1.3+playground.2026.11.24.d1b6f29`),
`yurt run -d`, one run each.

| Image                                              | `yurt run -d` to a started sandbox          |
| -------------------------------------------------- | ------------------------------------------- |
| slim                                               | 1.3-2.4 s                                   |
| Python only ("pymin", 12 MB compressed)            | 2.5-3.0 s                                   |
| full playground image (94 MB compressed)           | 9.0-9.6 s, with or without the shared lower |
| full playground image, first create on fresh state | 16.5-18.1 s                                 |

About 9 s of the full-image time is the image being copied, decompressed and
hashed several times; on Arm hosts, which hash in hardware, the same create took
about 4 s (Linux aarch64 under colima, same day). A fix is planned but not
merged. A first-command time (the delay from a started sandbox to a command's
first output) has not been measured; it is not claimed here.

Reproduce: install the train's `.deb`, then `time yurt run -d <image>` for each
image.

### Memory per sandbox

Measured 2026-11-24, same train and `.deb`, idle
`python3 -c 'import time;
time.sleep(10**9)'` as the main command, 20 sandboxes,
mean proportional set size (PSS) per sandbox from `/proc/<pid>/smaps`, two
rounds each.

| Host                                  | Precompiled code installed (`aot/`) | Module cache only |
| ------------------------------------- | ----------------------------------- | ----------------- |
| Google Cloud `n2-standard-8` (x86-64) | 75.5-76.0 MiB                       | 84.9-85.1 MiB     |
| Linux aarch64 under colima, 6 vCPU    | 76.7-76.9 MiB                       | 82.9-83.5 MiB     |

The first sandbox carries the shared code and costs more (172-184 MiB with
precompiled code; 224-263 MiB when it has to compile). The module-cache column's
mean includes the one sandbox that compiles.

Earlier, before that train (2026-11-19, `n2-standard-8`, a development build,
one run each, medians of 3): idle host RSS 209 MB per sandbox for the
Python-only image at `--memory 160m` (279 MB on the release before it), and 665
MB for the full playground image at `--memory 1g`. At that RSS, a 32 GB host
held about 157 Python-only sandboxes or 47 full-image ones (fill to 80 percent
of RAM, slope). No comparison with another sandbox system was run.

Reproduce: start N sandboxes running the idle command above, then sum `Pss` from
`/proc/<pid>/smaps` of each `yurt-runtime-wasmtime` worker, or read
`yurt stats --no-stream`. Use CPU-time deltas from `/proc/<pid>/stat`, not
`ps %cpu`, for CPU.

### Admission with 2 GiB of capacity

Measured 2026-11-24, same train, `--admission-capacity-bytes 2147483648`: the
daemon charged 163-164 MiB per create on x86-64 (175-176 MiB on aarch64) and
admitted 15 sandboxes in total on both. Real use at the first refusal was
1126-1191 MiB on x86-64, inside the 1638 MiB budget plus headroom.

### Whole-command workloads

Both runs used the released CLI `yurt 0.1.3+playground.2026.11.24.d1b6f29` and
the full playground image from train `playground-2026.11.24-d1b6f29`. Times are
wall-clock medians of 10 repetitions after one warm-up, with the minimum and
maximum in parentheses. Timed work includes starting the program inside its lane
and computing the output hash for sort and make. Sandbox creation and the CLI
round trip are outside the timed interval.

Native runs Alpine 3.22 programs on Linux. Yurt runs the image's Wasm builds,
including CPython 3.14 and Node with SpiderMonkey, while Alpine uses CPython
3.12 and Node with V8. The ratios include these runtime differences. The x86
lane runs Alpine x86-64 binaries inside Yurt using `yurtos-x86` 0.1.0-1 from
package index 76. Failed cells have no benchmark timing.

**2026-11-29**, 4-vCPU Intel Xeon cloud VM (2.30 GHz, 15 GB RAM, Linux 6.18.44).
The native and Yurt x86 lanes used the same x86-64 binaries.

| Workload           | native                | yurt                          | yurt-x86                 |
| ------------------ | --------------------- | ----------------------------- | ------------------------ |
| python fib(30)     | 0.089 s (0.084–0.097) | 0.944 s (0.828–1.095), 10.6x  | TIMEOUT (300 s)          |
| sort 2 files       | 0.367 s (0.353–0.411) | 0.785 s (0.698–0.876), 2.1x   | FAIL, exit 139 (SIGSEGV) |
| make build + run   | 0.071 s (0.063–0.171) | 3.646 s (3.382–4.498), 51x    | FAIL, exit 2             |
| tsc compile        | 1.216 s (1.157–1.366) | 29.221 s (28.003–30.046), 24x | FAIL, exit 134 (abort)   |
| typescript fib(30) | 0.054 s (0.048–0.063) | 1.908 s (1.652–2.214), 35x    | FAIL, exit 134 (abort)   |

**2026-11-30**, Apple M4 Mac (32 GB RAM) with a Colima arm64 Linux 6.8.0 VM,
running Ubuntu 24.04 in a container capped at four CPUs and 8 GB RAM. The native
lane used arm64 binaries. The Yurt x86 lane still used x86-64 binaries.

| Workload           | native (aarch64)      | yurt                          | yurt-x86                 |
| ------------------ | --------------------- | ----------------------------- | ------------------------ |
| python fib(30)     | 0.053 s (0.052-0.056) | 0.483 s (0.479-0.488), 9.1x   | TIMEOUT (300 s)          |
| sort 2 files       | 0.136 s (0.134-0.139) | 0.394 s (0.390-0.408), 2.9x   | FAIL, exit 139 (SIGSEGV) |
| make build + run   | 0.026 s (0.025-0.027) | 1.246 s (1.232-1.261), 48x    | FAIL, exit 2             |
| tsc compile        | 0.456 s (0.449-0.518) | 15.411 s (15.357-15.647), 34x | FAIL, exit 134 (abort)   |
| typescript fib(30) | 0.019 s (0.018-0.020) | 0.918 s (0.910-0.931), 49x    | FAIL, exit 134 (abort)   |

Reproduction requires access to the private `YurtOS/yurt-sandbox` repository.
Check out `854bbdd` and use Python 3.12+, npm, the matching CLI and image, and a
local yurt-packages checkout containing package index 76. The harness also needs
network access to `dl-cdn.alpinelinux.org` and the npm registry.

```sh
# x86-64 host
python3 bench/lanes/run.py --work /tmp/lanes --runs 10 --timeout 300 --pkg-repo "$PACKAGES"
# arm64 Linux host
python3 bench/lanes/run.py --work /tmp/lanes --arch aarch64 --runs 10 --timeout 300 --pkg-repo "$PACKAGES"
```

Set `PACKAGES` to the local package checkout path. The harness writes
`results.json` in the work directory and exits nonzero if a cell fails.

## What is not here

- First-command latency for the native CLI, and Jupyter-ready time natively.
- Browser first-visit bytes from a network capture.
- Any other system, run on the same machine with the same workload.

Add a row only with its date, train or version, hardware and command.
