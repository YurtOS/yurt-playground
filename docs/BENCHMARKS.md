# Benchmarks

_Measured between 2026-10-29 and 2026-12-12. Every number has its own date,
train, hardware and command; nothing here is an average over time. Where a
number is older than the train `playground-2026.12.10-e7aee5a` (the one
`artifacts/pins.json` names), the row says so._

These are measurements on the machines named, not guarantees. One section
compares Yurt with another system, Unkernel, on the same machine and workloads
([2026-12-12](#yurt-and-unkernel-the-same-workloads-2026-12-12), and the first
run, [2026-12-06](#yurt-and-unkernel-the-same-workloads-2026-12-06)); nothing
here was measured against Unikraft, Firecracker or a container runtime. What
does not work yet is in [Known limits](KNOWN_LIMITS.md).

## In the browser

Time from opening the page (Start pressed at load) until the shell answers a
typed line, and until Jupyter answers. Cold is a fresh browser profile with
nothing cached; warm is a second load in the same profile. The page is served
from a local server, so the download itself is fast.

**Re-measured 2026-12-09**, main at `1d4c0dc` with the pins and snapshots of
train `playground-2026.11.24-d1b6f29`, on an Apple M4 Mac with 32 GB (macOS
27.2.1), headless Playwright Chromium 140.0.7339.16 and WebKit 26.0. Each row is
the median of 5 runs, with the minimum-maximum range in brackets. Before each
run the 1-minute load average was 1.9-4.0 and no `cargo` or `rustc` process was
running; the runner waited whenever one was.

| Platform                       | Engine   | Time to a prompt, cold | Time to a prompt, warm | Jupyter ready, cold / warm        | Peak renderer memory, cold / warm           |
| ------------------------------ | -------- | ---------------------- | ---------------------- | --------------------------------- | ------------------------------------------- |
| desktop                        | Chromium | 2.30 s (1.83-2.42)     | 1.86 s (1.34-1.97)     | 4.4 s (4.4-4.6) / 3.8 s (3.7-4.0) | 1800 MiB (1717-1809) / 2342 MiB (2296-2356) |
| desktop, Safari's user agent   | Chromium | 2.35 s (2.01-2.50)     | 1.92 s (1.45-1.97)     | 4.5 s (4.5-4.7) / 4.0 s (4.0-4.1) | 1782 MiB (1750-1818) / 2306 MiB (2024-2338) |
| desktop                        | WebKit   | 1.60 s (1.56-2.46)     | 1.94 s (1.43-2.05)     | 7.1 s (7.0-7.4) / 7.1 s (7.0-7.2) | not measured                                |
| desktop, Go (`?env=go`)        | Chromium | 2.47 s (2.45-2.53)     | 1.91 s (1.91-1.92)     | none                              | 2117 MiB (2087-2132) / 2202 MiB (2086-2233) |
| tablet (iPad Pro 11 emulation) | Chromium | 2.92 s (2.85-2.98)     | 2.53 s (2.51-2.53)     | none                              | 1004 MiB (753-1019) / 999 MiB (901-1056)    |
| phone (iPhone 13 emulation)    | Chromium | 2.90 s (2.88-2.92)     | 2.53 s (2.48-2.53)     | none                              | 992 MiB (772-1013) / 1033 MiB (855-1062)    |

No run fell back to booting the image.

**Why the 2026-11-29 run was slower.** That run, on the same Mac and the same
train, took 4.37 s (3.91-4.60) cold and 3.55 s warm on desktop Chromium, about
twice the 2026-10-29 figures below. The cause was a fixed 1.5 s wait
(yurt-playground#418). Since 2026-10-30 a page in Safari measures how much
memory it can reserve before it restores, and then waited 1.5 s for the
measurement's reservations to be returned. The benchmark's desktop Chromium row
sent Safari's user agent then, so it took that path; a page in desktop Chrome
never waited. Since 2026-12-06 a desktop page does not wait (#431), and the
"desktop" row runs with Chrome's user agent; the "Safari's user agent" row is
the 2026-11-29 row's setup. Tablets and phones still wait the 1.5 s, because
whether iOS returns the reservations at once has not been measured on a device.
Their rows are about 1.4 s slower than the earlier run's tablet row; that the
wait is all of that gap was not measured here.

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
build and the host. They are cited, not re-measured here, except
[Restore with the released CLI and images](#restore-with-the-released-cli-and-images),
which anyone can repeat with the public images.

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

### Restore with the released CLI and images

**Measured 2026-12-10 (UTC)** on an Apple Silicon Mac (arm64), in Docker
(colima, 6 CPUs, 12 GiB, other work running on the machine), with the released
images `yurtos/yurt:latest` (yurt 0.1.3+playground.2026.12.09.4e5c630) and
`yurtos/yurt-sdk:latest` (SDK 0.0.51) and the playground image of
`desktop-playground-2026.12.10-e7aee5a`, by running the commands of
[Build your own service](BUILD_YOUR_OWN.md) as written. Each service counts its
requests; it was checkpointed after three, and three copies were restored from
the checkpoint, one after another. "Restore" is the time of one `yurt restore`
command, run through `docker exec`, until it returned; each copy's first request
(`count=4`), sent once all three were up, took about 10 ms. One run each.

| Service                                                    | Checkpoint | Restore, 3 copies      |
| ---------------------------------------------------------- | ---------: | ---------------------- |
| Python 3.14 in the playground image (`yurt run -d`)        |     0.79 s | 1.74 s, 1.59 s, 1.54 s |
| Go, the program alone `FROM scratch` (`yurt run --init`)   |     0.49 s | 0.30 s, 0.31 s, 0.29 s |
| Rust, the program alone `FROM scratch` (`yurt run --init`) |     0.05 s | 0.10 s, 0.11 s, 0.09 s |

The guide's [measured times](BUILD_YOUR_OWN.md#measured-times) have the build
and first-start times, and checkpoint sizes, from an earlier run on the same
kind of machine.

### Restore from a checkpoint to the first command (development build)

A measurement of a development build, not of a release: **measured 2026-12-06**
on an Apple M4 Mac with 32 GB (macOS 27.2), with the `yurt` CLI and daemon built
from the main branch of their repository (`687c535`) and the runtime and kernel
built from kernel main (`ecda97e4e3`), release profile. Time from starting
`yurt restore FILE` until `yurt exec NAME true` has exited, measured outside
both commands. Each row is the median of 5 runs, with the minimum-maximum range
in brackets. A cold run is the first restore after `yurt daemon stop` and
`yurt daemon start`; a warm run is the next restore in the same daemon. The
host's file cache and the daemon's precompiled-module cache stay populated in
both. The 1-minute load average was about 3 to 4.

The images are the train's (`playground-2026.11.24-d1b6f29`) slim image and full
playground image, each with one change: the session broker in the images
released then could not be checkpointed, so it was rebuilt from kernel main with
SDK 0.0.44 and swapped into each image, which was then compressed again (zstd
level 19). The checkpoint is of an idle `yurt run -d <image>` sandbox after one
`exec`: init, the session broker and one sleeping process, with a 2.3 MB (slim)
or 3.7 MB (full) memory file in the checkpoint.

| Image                         | Cold                | Warm                | Of the warm time, `yurt exec` |
| ----------------------------- | ------------------- | ------------------- | ----------------------------- |
| slim (81 MiB tar)             | 466 ms (453-478)    | 429 ms (428-431)    | 8.9 ms (8.8-9.6)              |
| full playground (361 MiB tar) | 1494 ms (1491-1501) | 1451 ms (1449-1456) | 8.9 ms (8.9-9.1)              |

Where the warm time goes (median ms; the phases were timed with temporary
instrumentation that is not in either repository):

| Phase                                                            | slim | full |
| ---------------------------------------------------------------- | ---: | ---: |
| CLI start, register the checkpoint, unpack it, start the worker  |    7 |    7 |
| Preflight: the worker reads and checks the checkpoint            |   26 |   27 |
| Read the memory file                                             |  0.1 |  0.2 |
| Load the compiled kernel from the module cache                   |   26 |   26 |
| Check the guest modules, admit the checkpoint                    |   37 |   38 |
| Prepare the image lower: decompress and hash the whole image     |   88 |  359 |
| Start the kernel; it hashes the whole lower tar, then indexes it |  166 |  766 |
| Replay the image's file bookkeeping and the overlay              |    3 |  116 |
| Admit the restore against the new kernel's filesystem            |   26 |   29 |
| Create the 3 processes (instantiate their modules)               |   21 |   21 |
| Install guest memory                                             |    7 |    7 |
| Kernel adopts the captured state                                 |    3 |   34 |
| Resume the session broker, start the process runners             |  0.5 |  0.7 |
| Daemon and CLI finish, start `yurt exec`                         |   14 |   13 |
| First command (`yurt exec NAME true`)                            |  5.6 |  5.5 |

There is no decompression of guest memory: the checkpoint stores the nonzero
pages uncompressed. Cold runs differ from warm ones by about 40 ms, all in the
first commands of the new daemon (registering the checkpoint and the preflight).
Restoring with a kernel the module cache has not seen adds about 1.1 s once, to
compile it.

Two of these phases scale with the image, not with the sandbox: on the full
image, 1.13 s of the 1.45 s is preparing the image lower and starting the kernel
on it, and most of that is the image being decompressed and hashed on the host
and then hashed again inside the kernel. In a one-off run with the kernel's
whole-file hash removed (not a safe change, only a measurement), the warm
restore took 760 ms (757-763, 3 runs) for the full image and 283 ms (274-284)
for the slim one. A native SHA-256 of the full image's 361 MiB tar takes 117 ms
on this Mac, about six times faster than the kernel's hash.

Reproduce: build `yurt`, `yurt-sandboxd` and `yurt-runtime-wasmtime` from main,
point `YURT_SANDBOXD_BIN`, `YURT_RUNTIME_BIN` and `YURT_KERNEL_WASM` at them,
then

```sh
yurt run -d --name src <image>
yurt exec src true
yurt checkpoint src ck.tar
# cold: yurt daemon stop; yurt daemon start; then
time (yurt restore --name r ck.tar && yurt exec r true)
yurt rm r
```

## Yurt and Unkernel: the same workloads (2026-12-12)

The [2026-12-06 comparison](#yurt-and-unkernel-the-same-workloads-2026-12-06)
run again with the newest release of each system: the same workloads, inputs,
metrics and machine, and the same harness with only the changes the new versions
needed (listed under [Harness changes](#harness-changes-since-12-06)). Unkernel
was again only run, from its npm package and its public page; none of its code
is in this repository. One run was added: the native comparison on an x86-64
Linux VM.

**Machine and versions.** Apple M4 (10 cores), 32 GB, macOS 27.2.1, measured
2026-12-12: native 21:38-21:52 UTC (1-minute load average 1.2-2.9), browser
21:54-22:13 UTC (2.4-5.3). Nothing else heavy ran (`ps` checked before each
batch; the load is in each log line).

|          | Yurt                                                                                                                                                                                                                                                                                                                                                 | Unkernel                                                                                                                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native   | released CLI `yurt 0.1.3+playground.2026.12.10.e7aee5a` (train `playground-2026.12.10-e7aee5a`, tarball sha256 `065de780…`), private daemon (`YURT_HOME=/tmp/yhb2`), 4 vCPUs (the CLI's default, as many as the host has up to 4; `nproc` in a sandbox printed 4, checked by hand); full playground image for Python and shell, slim image for clang | npm `unkernel@0.3.0-261211-8c60aa6` (commit `8c60aa6`) under Node 24.24.0 (JSPI on by default; the package needs Node 24.20 or later), Alpine 3.24 (`alpine.erofs` of that release), one CPU (the SDK's default), 2048 MiB |
| Browser  | the same train's page served from this checkout (main at `2a8d0eb`; the page commits after the train's `32ae7bb` do not touch the `?start` boot path) by `scripts/serve.ts` on 127.0.0.1, Playwright 1.55.0's Chromium 140.0.7339.16, headless, 1280x800, 1 CPU                                                                                      | <https://unkernel.dev/> as served that day: kernel `7.3.8+ #bdb9ff8723eb SMP Tue Dec 8 09:12:39 UTC 2026`, Debian 13, 4 CPUs, same Chromium                                                                                |
| Python   | CPython 3.14.7, NumPy 2.5.0 (in the image)                                                                                                                                                                                                                                                                                                           | native: Alpine's `python3`, NumPy 2.4.6 (`apk`); browser: Debian's `python3`, NumPy 2.2.4 (`apt`)                                                                                                                          |
| Compiler | clang 23.1.3 (`pkg install clang`), emitting wasm                                                                                                                                                                                                                                                                                                    | native: Alpine's `clang` + `build-base`; browser: Debian's clang; both emitting aarch64                                                                                                                                    |

The browser rows use the train's page served locally from this checkout, as on
12-06, not the live site (play.yurtos.com).

Every run gave the same checksums as on 12-06
(`nbody -0.169075164 -0.169083713`, `matmul … 100659197.0`,
`compiled 2335178996`, `shell 11268276 2062 9a1e155f582c …`).

### Native, Mac: `yurt run` vs Unkernel under Node

Columns as on 12-06: TTFO cold is one session, TTFO warm the median of 3
sessions, steady the median of 5 runs after a warm-up (min-max), peak the
resident set of the warm session with the 5 runs (cold in brackets where it
differs from it by more than 25%).

| Workload | TTFO cold, Yurt / Unkernel | TTFO warm, Yurt    | TTFO warm, Unkernel | Steady, Yurt       | Steady, Unkernel   | Steady ratio | Peak MiB, Yurt / Unkernel          |
| -------- | -------------------------- | ------------------ | ------------------- | ------------------ | ------------------ | ------------ | ---------------------------------- |
| boot     | 4.34 s / 1.03 s            | 0.24 s (0.23-0.25) | 0.18 s (0.17-0.18)  | 0.01 s (0.01-0.01) | <0.01 s            | n/a          | 102 / 258                          |
| shell    | 7.77 s / 14.3 s            | 3.16 s (3.15-3.17) | 13.5 s (13.5-13.7)  | 2.92 s (2.89-2.92) | 12.7 s (12.6-12.8) | Yurt 4.3x    | 155 / 379                          |
| nbody    | 7.20 s / 17.1 s            | 3.10 s (3.09-3.12) | 12.3 s (12.2-12.5)  | 2.53 s (2.53-2.54) | 11.6 s (11.5-11.6) | Yurt 4.6x    | 225 / 310 (418 cold)               |
| numpy    | 7.18 s / 10.0 s            | 1.36 s (1.36-1.37) | 2.55 s (2.54-2.56)  | 0.22 s (0.22-0.24) | 1.99 s (1.96-2.03) | Yurt 9.1x    | 224 / 388 (544 cold)               |
| compile  | 127 s / 41.2 s             | 11.1 s (10.9-11.3) | 29.6 s (29.4-29.6)  | 2.07 s (2.07-2.11) | 29.6 s (29.3-29.7) | Yurt 14x     | 1111 (3368 cold) / 607 (1052 cold) |

**Change since 12-06** (12-06 → 12-12; lower is better everywhere):

| Workload | Yurt TTFO warm | Yurt steady | Yurt peak MiB      | Unkernel TTFO warm | Unkernel steady | Unkernel peak MiB |
| -------- | -------------- | ----------- | ------------------ | ------------------ | --------------- | ----------------- |
| boot     | 2.51 → 0.24 s  | 0.02 → 0.01 | 704 → 102          | 0.28 → 0.18 s      | <0.01 → <0.01   | 222 → 258         |
| shell    | 6.56 → 3.16 s  | 4.08 → 2.92 | 791 → 155          | 15.0 → 13.5 s      | 14.8 → 12.7     | 427 → 379         |
| nbody    | 5.59 → 3.10 s  | 2.71 → 2.53 | 911 → 225          | 12.8 → 12.3 s      | 12.3 → 11.6     | 304 → 310         |
| numpy    | 3.68 → 1.36 s  | 0.37 → 0.22 | 919 → 224          | 3.52 → 2.55 s      | 3.18 → 1.99     | 531 → 388         |
| compile  | 18.9 → 11.1 s  | 2.53 → 2.07 | 1846 → 1111 (warm) | 35.1 → 29.6 s      | 33.4 → 29.6     | 593 → 607 (warm)  |

TTFO cold, 12-06 → 12-12: Yurt boot 11.9 → 4.34 s, shell 15.0 → 7.77, nbody 11.1
→ 7.20, numpy 9.08 → 7.18, compile 157 → 127; Unkernel boot 1.71 → 1.03, shell
16.1 → 14.3, nbody 17.9 → 17.1, numpy 11.9 → 10.0, compile 43.7 → 41.2.

- Yurt's warm start (`yurt run -d` returning) is now 0.23-0.25 s, from about 2.5
  s; it is within 0.06 s of Unkernel's warm boot. Its cold TTFO still includes
  `yurt pull playground` (49.6 MB now, 2.5-4.1 s) and the first create.
- Yurt's resident set fell 4-7x (1.7x for compile) for the same process (the
  sandbox's one `yurt-runtime-wasmtime` worker; checked with `ps` that a sandbox
  still runs in that one process). The cause was not investigated here.
- Yurt's warm compile still includes `pkg install clang` (54.2 MB, unchanged) in
  every new sandbox; the cold compile is still mostly compiling clang's wasm
  once.
- Yurt ran with 4 vCPUs and Unkernel on one CPU, as on 12-06; every workload but
  the shell pipeline is single-threaded.
- Unkernel's numpy row improved most (steady 3.18 → 1.99 s); its other rows
  improved 6-14% (shell 14.8 → 12.7 s, nbody 12.3 → 11.6 s, compile 33.4 → 29.6
  s).

### Native, GCE n2-standard-4 x86-64 Linux

A second native run, the same harness and workloads, on one GCE `n2-standard-4`
VM in `us-central1-a`: 4 vCPUs (2 cores with 2 threads each) of an Intel Xeon @
2.80 GHz (family 6, model 85, stepping 7: Cascade Lake), 16 GB, KVM, Ubuntu
24.04.5 LTS with kernel 7.0.0-1021-gcp, 50 GB pd-balanced disk. Measured
2026-12-12 22:14-22:59 UTC (1-minute load average 0.0-1.7). Released binaries
only: the train's `yurt-x86_64-unknown-linux-gnu.deb` (sha256 `326140766c…`,
`yurt 0.1.3+playground.2026.12.10.e7aee5a`) installed with `apt`, and npm
`unkernel@0.3.0-261211-8c60aa6` under Node 24.24.0 (nodejs.org's linux-x64
build). Yurt ran with 4 vCPUs (the CLI's default; `nproc` in a sandbox on the VM
printed 4, checked by hand), Unkernel on one CPU. The VM was deleted after the
run. There is no 12-06 run to compare it with.

One difference from the Mac: Yurt's cold sessions pull the playground image from
the same release file copied to the VM (`PLAYGROUND_IMG`, 0.03 s), not from
GitHub, so its cold TTFO has no download in it (on the Mac the pull took 2.5-4.1
s).

| Workload | TTFO cold, Yurt / Unkernel | TTFO warm, Yurt    | TTFO warm, Unkernel | Steady, Yurt       | Steady, Unkernel   | Steady ratio | Peak MiB, Yurt / Unkernel         |
| -------- | -------------------------- | ------------------ | ------------------- | ------------------ | ------------------ | ------------ | --------------------------------- |
| boot     | 9.85 s / 1.23 s            | 0.97 s (0.95-1.34) | 0.59 s (0.58-0.60)  | 0.02 s (0.02-0.03) | 0.01 s (0.00-0.03) | n/a          | 393 (292 cold) / 224              |
| shell    | 23.1 s / 49.4 s            | 14.1 s (14.0-14.3) | 48.7 s (48.1-49.0)  | 13.0 s (13.0-13.1) | 46.1 s (45.9-46.6) | Yurt 3.5x    | 119 (350 cold) / 323              |
| nbody    | 19.5 s / 44.8 s            | 10.4 s (10.3-10.7) | 39.7 s (39.3-40.0)  | 8.23 s (8.20-8.24) | 38.4 s (37.6-41.8) | Yurt 4.7x    | 207 (470 cold) / 281 (365 cold)   |
| numpy    | 15.0 s / 23.6 s            | 5.64 s (5.61-6.02) | 9.75 s (9.67-9.80)  | 0.90 s (0.88-0.90) | 7.82 s (7.74-7.98) | Yurt 8.7x    | 207 (423 cold) / 341 (469 cold)   |
| compile  | 422 s / 137 s              | 38.2 s (38.1-39.1) | 104 s (104-106)     | 8.64 s (8.60-8.75) | 109 s (106-109)    | Yurt 13x     | 1160 (3326 cold) / 480 (898 cold) |

- The steady ratios are close to the Mac's: 3.5-13x here, 4.3-14x there.
- Both systems are 3.3-4.5x slower here than on the M4 (Yurt shell 13.0 s
  against 2.92 s, nbody 8.23 against 2.53; Unkernel shell 46.1 against 12.7,
  nbody 38.4 against 11.6).
- Yurt's warm start is 0.95-1.34 s here (Mac 0.24 s) and its cold compile 422 s
  (Mac 127 s), most of it compiling clang's wasm to native code once.
- Yurt's warm boot session peaked at 393 MiB here and 102 MiB on the Mac; the
  other warm peaks differ from the Mac's by 4-23%.

### Browser: the playground page vs the Unkernel page (Chromium)

Columns as on 12-06: TTFO cold one session, TTFO warm the mean of 2 reloads
(min-max), steady the median of 5 runs in the cold session, peak the renderers
of the cold session.

| Workload | TTFO cold, Yurt / Unkernel | TTFO warm, Yurt    | TTFO warm, Unkernel | Steady, Yurt       | Steady, Unkernel   | Steady ratio                                 | Peak renderer MiB, Yurt / Unkernel |
| -------- | -------------------------- | ------------------ | ------------------- | ------------------ | ------------------ | -------------------------------------------- | ---------------------------------- |
| boot     | 45.4 s / 3.00 s ⚠          | 8.75 s (8.73-8.77) | 2.28 s (2.21-2.36)  | 0.03 s (0.03-0.09) | 0.26 s (0.17-0.28) | n/a                                          | 2104 / 571                         |
| shell    | 57.2 s / 7.28 s ⚠          | 17.5 s (15.3-19.6) | 6.36 s (6.23-6.49)  | 10.6 s (10.5-10.6) | 3.07 s (3.00-3.21) | Unkernel 3.5x (different tools, 1 vs 4 CPUs) | 2278 / 832                         |
| nbody    | 53.5 s / 47.9 s ⚠          | 12.0 s (11.7-12.2) | 12.8 s (12.8-12.8)  | 2.32 s (2.31-2.33) | 8.46 s (8.31-8.65) | Yurt 3.6x                                    | 2233 / 1282                        |
| numpy    | 49.2 s / 57.9 s ⚠          | 11.2 s (11.1-11.2) | 6.09 s (5.90-6.29)  | 1.24 s (1.23-1.26) | 2.48 s (2.45-2.50) | Yurt 2.0x                                    | 2262 / 1393                        |
| compile  | 77.5 s / 89.4 s ⚠          | 34.7 s (34.6-34.7) | 29.9 s (29.8-30.1)  | 2.84 s (2.81-2.88) | 27.6 s (27.0-28.7) | Yurt 9.7x                                    | 3371 / 2329                        |

**Change since 12-06** (12-06 → 12-12):

| Workload | Yurt TTFO cold | Yurt TTFO warm | Yurt steady | Yurt peak MiB | Unkernel TTFO cold | Unkernel TTFO warm | Unkernel steady | Unkernel peak MiB |
| -------- | -------------- | -------------- | ----------- | ------------- | ------------------ | ------------------ | --------------- | ----------------- |
| boot     | 2.10 → 45.4 s  | 46 → 8.75 s    | 0.07 → 0.03 | 732 → 2104    | 2.68 → 3.00 s      | 1.47 → 2.28 s      | 0.03 → 0.26     | 472 → 571         |
| shell    | 26.2 → 57.2 s  | 23.4 → 17.5 s  | 12.0 → 10.6 | 2500 → 2278   | 7.32 → 7.28 s      | 4.58 → 6.36 s      | 3.03 → 3.07     | 755 → 832         |
| nbody    | 73.0 → 53.5 s  | 11.6 → 12.0 s  | 2.54 → 2.32 | 2316 → 2233   | 52.1 → 47.9 s      | 11.0 → 12.8 s      | 8.97 → 8.46     | 1143 → 1282       |
| numpy    | 90.2 → 49.2 s  | 11.0 → 11.2 s  | 1.62 → 1.24 | 2356 → 2262   | 65.5 → 57.9 s      | 4.68 → 6.09 s      | 2.07 → 2.48     | 1327 → 1393       |
| compile  | 42.4 → 77.5 s  | 85 → 34.7 s    | 3.84 → 2.84 | 3080 → 3371   | 104.5 → 89.4 s     | 32.6 → 29.9 s      | 29.5 → 27.6     | 2180 → 2329       |

⚠ **The playground's snapshot is stale again on this train**, as it was on
11-24. Every Yurt load logged
`[snapshot] the snapshot's Python set is …, the
live index offers …; booting the image instead`:
the snapshot holds the `yurt_2` builds of python, numpy, pyzmq and
jupyter-kernel (and make `yurt_0`), and the package index has since moved to
`yurt_3` (`yurt_1`). So the page boots the slim image and installs the Python
set from the network on every load instead of restoring the snapshot.

**These browser rows predate yurt-playground#455.** On 2026-12-13 it re-pinned
all four snapshots to the `yurt_3` set, and the site was redeployed with it.
With #455, a manual check on 2026-12-13 on the same Mac (#455's head `4bf420d`,
served locally; `scripts/measure-boot.ts --device desktop --engine
chromium`, no
committed log) reached a prompt in 2.31 s cold and 1.77 s warm. That is the time
to a prompt as that tool measures it, not this harness's TTFO. So the Yurt TTFO
rows above overstate today's playground and should be measured again. The steady
rows ran after the install finished and should not depend on the snapshot (not
measured); the peak renderer memory includes the Python install.

What else changed on the Yurt page between the trains:

- In these runs the page showed its `running` status only once the Python set
  was installed, and the harness waits for that status and a `$` prompt
  (unchanged since 12-06). On 12-06 the prompt counted at about 2 s, before the
  install; here the Yurt TTFO includes the install: 45-51 s cold, 8.6-9.3 s in
  nine of ten warm reloads. One warm reload ("yurt warm shell 2") reached
  `running` and a prompt at 1.0 s, before the install; why was not investigated.
  That is why Yurt's cold boot went from 2.1 s to 45.4 s and its cold compile
  from 42.4 s to 77.5 s; the warm rows, which included the install both times,
  are about the same or better (warm compile 85 → 34.7 s).
- A warm reload now transfers 0.5-0.6 MB in six of ten sessions (12-06: 63-126
  MB in every one): the Python set and clang come from the browser cache. The
  other four transferred 21-63 MB.
- Steady times improved 9-26% (shell 12.0 → 10.6 s, compile 3.84 → 2.84 s).
- The cold boot's peak renderer memory (2104 MiB, 12-06: 732) is not comparable:
  it now includes the Python install, which the 12-06 boot row ended before.
  Where both runs included it (shell, nbody, numpy), Yurt's peak fell 3-9%; for
  compile it rose 9% (3080 → 3371 MiB).

On the Unkernel page, a reload takes 2.0-2.2 s to a prompt (12-06: 1.4-1.9 s),
so its warm TTFO rose by 0.8-1.8 s for boot, shell, nbody and numpy; the steady
`echo boot ok` went from 0.03 to 0.26 s. Its steady nbody and compile improved
6% (8.97 → 8.46 s, 29.5 → 27.6 s), shell did not change, and numpy got 20%
slower (2.07 → 2.48 s).

**Bytes transferred** on a cold load (same method as 12-06): Yurt 106-224 MB
(12-06: 112-239); Unkernel 9.5 MB to a shell (9.3), 22.6-172.3 MB with its
packages (22.6-173.9). A warm reload: Yurt 0.5-63 MB (63-126); Unkernel 0-3 MB
(0-15).

### Remaining gaps (12-06 → 12-12)

Where Unkernel was ahead on 12-06. Download sizes are the sizes of the release
files and the npm tarball, not bytes captured on the wire; the browser row is a
capture, as above.

| Gap                                | Yurt                                                                                                                                                                                                        | Unkernel                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Memory per sandbox, native, warm   | 102-1111 MiB (12-06: 704-1846)                                                                                                                                                                              | 258-607 MiB (222-593)                               |
| Memory, browser renderers, cold    | 2104-3371 MiB (732-3080; boot not comparable, see above)                                                                                                                                                    | 571-2329 MiB (472-2180)                             |
| Download, native (file sizes)      | CLI for macOS 139.5 MB (176.7), Linux x86-64 .deb 109.6 MB (206.9), playground image 49.6 MB (94.3), slim image 6.3 MB (25.9), clang package 54.2 MB (54.2)                                                 | npm package 6.6 MB (6.5), Alpine image 3.9 MB (4.0) |
| Download, browser, cold to a shell | 127 MB (112)                                                                                                                                                                                                | 9.5 MB (9.3)                                        |
| Warm boot, native                  | 0.24 s (2.51)                                                                                                                                                                                               | 0.18 s (0.28)                                       |
| Resume latency                     | not measured by this harness; [Restore with the released CLI and images](#restore-with-the-released-cli-and-images) has 1.54-1.74 s for a Python service (2026-12-10, in Docker under colima, CLI of 12-09) | n/a (not measured)                                  |

### Conclusion (2026-12-12)

For computation, the gap still holds and is about the same: on the Mac, compiled
wasm on Yurt ran the n-body loop 4.6x (native) and 3.6x (browser) faster than
Unkernel's emulated aarch64, clang 14x and 9.7x, and the BusyBox pipeline 4.3x
natively; the x86-64 VM gives the same ratios (3.5-13x). Unkernel improved its
own native numbers by 6-14% and its NumPy row by a third, but closed none of the
gaps; Yurt did most of the closing. Natively, Yurt's warm start fell from 2.5 s
to 0.24 s (Unkernel 0.18 s), and its resident set from 704-1846 MiB to 102-1111
MiB, now below Unkernel's for every workload but compile. Its native download is
smaller (CLI for macOS 139.5 MB, image 49.6 MB) but still far above Unkernel's
6.6 MB package and 3.9 MB image. In the browser, Unkernel still boots to a shell
in 2-3 s on 9.5 MB, keeps its packages across reloads, and uses 1.4-3.7x less
renderer memory. In these runs the playground restored no snapshot (its pin was
stale), so Yurt loads installed Python first (45-51 s cold, about 9 s warm), and
that, not compute, dominated Yurt's first output in the browser; #455 re-pinned
the snapshots on 12-13 (a prompt in 2.31 s cold in a manual check on 12-13), so
those rows are due to be measured again.

### Harness changes since 12-06

The scripts are in
[`benchmarks/unkernel-2026-12-12/`](benchmarks/unkernel-2026-12-12/), copied
from the 12-06 ones; the workloads are byte-identical. Changes:

- `run-native.sh`: the private daemon's home is `/tmp/yhb2`; it refuses to run
  under Node older than 24.20 (the new Unkernel package needs it; JSPI is on by
  default there, and the `--experimental-wasm-jspi` flag is kept as a no-op);
  the load average is read from `/proc/loadavg` on Linux; and, for the GCE run
  only, `PLAYGROUND_IMG` makes the playground image's pull read the release file
  from disk (`yurt pull -t playground FILE`), because the image's repository is
  private and the VM had no GitHub token. For the same reason, readers outside
  the project cannot reproduce Yurt's cold pull (`yurt pull playground` needs
  access to that repository).
- `yurt-native.mjs`: `YURT_TAG` names the tag of an image given as a file (for
  `PLAYGROUND_IMG`).
- `uk-native.mjs`: also logs the guest's CPU count (`vm.stats().cpus`, 1 in
  every run) and the Node version.
- Browser scripts: unchanged.

```sh
npm install --no-save unkernel@0.3.0-261211-8c60aa6 playwright@1.55.0
gh release download desktop-playground-2026.12.10-e7aee5a -R YurtOS/yurt-playground -p 'yurt-aarch64-apple-darwin.tar.gz'
tar xzf yurt-aarch64-apple-darwin.tar.gz
scripts/install-pinned-artifacts.sh && YURT_INSTALL_SNAPSHOT=1 scripts/install-pinned-artifacts.sh
B=docs/benchmarks/unkernel-2026-12-12
# Node 24.20 or later first in PATH
YURT_CLI_DIR=$PWD/yurt/lib/yurt SLIM=$PWD/artifacts/playground-slim.yurtimg \
  WORK=/tmp/ukwork2 OUT=native.jsonl $B/scripts/run-native.sh
deno run -A scripts/serve.ts &   # http://127.0.0.1:4173
WORK=/tmp/ukwork2/br OUT=browser.jsonl $B/scripts/run-browser.sh
node $B/scripts/summarize.mjs native.jsonl; node $B/scripts/summarize.mjs browser.jsonl
```

The GCE run, on the VM after copying the scripts, workloads and both images:

```sh
# On the VM (Ubuntu 24.04, x86-64): the train's .deb, Node 24.24, the package
sudo apt-get install -y ./yurt-x86_64-unknown-linux-gnu.deb
npm install --no-save unkernel@0.3.0-261211-8c60aa6
YURT_CLI_DIR=/usr/bin SLIM=$HOME/playground-slim.yurtimg PLAYGROUND_IMG=$HOME/playground.yurtimg \
  WORK=/tmp/ukw OUT=native-gce.jsonl sh scripts/run-native.sh
```

## Yurt and Unkernel: the same workloads (2026-12-06)

The same Python, compile and shell workloads on Yurt and on
[Unkernel](https://github.com/pithings/unkernel), on one machine, in the browser
and natively. Unkernel is Linux 7.x compiled to wasm, with user programs as
aarch64 binaries run by an interpreter plus a JIT; Yurt runs programs compiled
to wasm on its own kernel. The question is whether compiled wasm computes much
faster than Unkernel's emulated aarch64.

Unkernel is GPL-2.0 (its SDK MIT): it was only run, from its npm package and its
public page. None of its code is in this repository.

**Machine and versions.** Apple M4 (10 cores), 32 GB, macOS 27.2.1, measured
2026-12-06 between 08:25 and 09:55 UTC. Other processes on the Mac kept the
1-minute load average at 2.1-5.9 (it is in each log line); nothing else heavy
ran.

|          | Yurt                                                                                                                                                                                                                                 | Unkernel                                                                                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native   | released CLI `yurt 0.1.3+playground.2026.11.24.d1b6f29` (train `playground-2026.11.24-d1b6f29`, tarball sha256 `19064328…`), private daemon (`YURT_HOME=/tmp/yhb`); full playground image for Python and shell, slim image for clang | npm `unkernel@0.3.0-261202-b033dc7` (commit `b033dc7`) under Node 24.14.0 (`--experimental-wasm-jspi`), Alpine 3.24.4 (`alpine.erofs` of that release), one CPU (the SDK's default), 2048 MiB |
| Browser  | the same train served from this checkout by `scripts/serve.ts` on 127.0.0.1 (see below), Playwright 1.55.0's Chromium 140.0.7339.16, headless, 1280x800                                                                              | <https://unkernel.dev/> as it was that day (kernel `7.3.4+ #c7a405545d92`, Debian 13.7, 4 CPUs), same Chromium                                                                                |
| Python   | CPython 3.14.7, NumPy 2.5.0 (in the image)                                                                                                                                                                                           | native: Alpine's `python3`, NumPy 2.4.6 (`apk`); browser: Debian's `python3`, NumPy 2.2.4 (`apt`)                                                                                             |
| Compiler | clang 23.1.3 (`pkg install clang`), emitting wasm                                                                                                                                                                                    | native: Alpine's `clang` + `build-base`; browser: Debian clang 19.1.7; both emitting aarch64                                                                                                  |

**The live playground was not used.** From this Mac's network,
`yurt-playground.pages.dev` resolves to an ISP block page and its TLS is reset,
so the browser rows use the same train's page served locally, as the rows above
do. Its files come over loopback, so its download times are close to zero; the
byte counts below are what a visitor would download.

### Workloads

Identical inputs on both systems, in
`benchmarks/unkernel-2026-12-06/workloads/`. Each one prints a line that must
match across systems, and it did (every run gave the same checksums):

- **boot**: `echo boot ok` as the first command, so its time to first output is
  the time to a shell.
- **nbody**: pure-Python n-body, 200000 steps (`nbody.py`; 0.47 s on the Mac's
  own Python).
- **numpy**: `import numpy`, then ten float64 256x256 matrix multiplies
  (`matmul.py`).
- **compile**: `awk` writes a 3207-line C file, `clang -O2` compiles and links
  it, and it runs (`gen-c.awk`; 0.58 s with the Mac's clang).
- **shell**: a pipeline over 11.3 MB of generated text: `seq`, `awk`, `sort`,
  `cut`, `uniq -c`, `grep -c`, `sed`, `md5sum` (`shell.sh`; 0.57 s on the Mac).
  Yurt and Unkernel under Node run BusyBox. **The Unkernel page runs Debian's
  GNU `sort`/`sed` and `mawk`, not BusyBox**, so its shell row is not the same
  program.

Where a system has to install something first, the command does it and the time
counts: Unkernel installs Python, NumPy and clang (`apk` natively onto a data
disk, `apt` on the page into its persistent disk); Yurt installs clang with
`pkg` in every new sandbox (it has no persistent package store), and the
playground page installs its Python set itself after boot.

### Metrics

- **Time to first output (TTFO)**: from the start of the session until the
  workload's output line. Cold: nothing cached (an empty `YURT_HOME` and
  `yurt pull`; an empty Unkernel cache dir and a new data disk; a new browser
  profile), so downloads and installs count. One sample each. Warm: a new
  sandbox or VM, or a page reload, with every cache filled: the median of 3
  sessions natively, the mean of 2 reloads in the browser (min-max in brackets).
- **Steady**: in the same sandbox, VM or page, one warm-up run and then the
  median of 5 runs (min-max), each timed on the host from issuing the command to
  its output (natively `yurt exec` or `vm.exec()`; in the browser Enter to an
  end marker on the screen).
- **Peak memory**: the resident set, sampled with `ps` every 100-200 ms. Yurt
  native: the sandbox's `yurt-runtime-wasmtime` worker (not the daemon or the
  CLI). Unkernel native: the Node process, which holds the kernel and the
  harness. Browser: the sum of Chromium's renderer processes (the page and its
  workers, wasm memory included). Native rows take the warm session with the 5
  runs (cold in brackets where it differs much); browser rows take the cold
  session, which also ran the 5 runs.

### Native: `yurt run` vs Unkernel under Node

| Workload | TTFO cold, Yurt / Unkernel | TTFO warm, Yurt               | TTFO warm, Unkernel | Steady, Yurt       | Steady, Unkernel   | Steady ratio | Peak MiB, Yurt / Unkernel          |
| -------- | -------------------------- | ----------------------------- | ------------------- | ------------------ | ------------------ | ------------ | ---------------------------------- |
| boot     | 11.9 s / 1.71 s            | 2.51 s (2.45-3.63)            | 0.28 s (0.27-0.28)  | 0.02 s (0.02-0.05) | <0.01 s            | n/a          | 704 / 222                          |
| shell    | 15.0 s / 16.1 s            | 6.56 s (6.30-6.70)            | 15.0 s (14.3-16.3)  | 4.08 s (4.00-4.27) | 14.8 s (14.1-15.9) | Yurt 3.6x    | 791 / 427                          |
| nbody    | 11.1 s / 17.9 s            | 5.59 s (5.48-5.72)            | 12.8 s (12.4-13.5)  | 2.71 s (2.68-2.84) | 12.3 s (12.0-12.7) | Yurt 4.5x    | 911 / 304                          |
| numpy    | 9.08 s / 11.9 s            | 3.68 s (3.66-3.69)            | 3.52 s (3.50-3.80)  | 0.37 s (0.34-0.57) | 3.18 s (3.09-3.93) | Yurt 8.6x    | 919 / 531                          |
| compile  | 157 s / 43.7 s             | 18.9 s (17.6-19.7), see below | 35.1 s (31.9-35.1)  | 2.53 s (2.49-2.84) | 33.4 s (30.4-38.4) | Yurt 13x     | 1846 (4355 cold) / 593 (1030 cold) |

- Yurt's cold compile (157 s) is mostly compiling clang's wasm to native code
  once (the daemon's module cache then keeps it); its warm TTFO includes
  `pkg install clang` (54.2 MB, about 11 s) in every new sandbox. Unkernel's
  data disk keeps clang installed, so its warm TTFO is boot plus one compile.
- Yurt's cold TTFO includes `yurt pull playground` (94.3 MB, 3-9 s) and the
  first create on an empty store; its warm boot is about 2.5 s against
  Unkernel's 0.28 s.
- The numpy row is mostly interpreter start and `import numpy`: Python's own
  timer put the ten multiplies at 0.11 s on Yurt and 0.29 s on Unkernel.
- Yurt ran with up to 4 vCPUs (the CLI's default here), Unkernel on one CPU;
  every workload but the shell pipeline is single-threaded.

### Browser: the playground page vs the Unkernel page (Chromium)

| Workload | TTFO cold, Yurt / Unkernel | TTFO warm, Yurt     | TTFO warm, Unkernel | Steady, Yurt       | Steady, Unkernel   | Steady ratio                                 | Peak renderer MiB, Yurt / Unkernel |
| -------- | -------------------------- | ------------------- | ------------------- | ------------------ | ------------------ | -------------------------------------------- | ---------------------------------- |
| boot     | 2.10 s / 2.68 s            | 46 s (11.1-81.5) ⚠  | 1.47 s (1.46-1.47)  | 0.07 s (0.03-0.13) | 0.03 s (0.03-0.04) | n/a                                          | 732 / 472                          |
| shell    | 26.2 s / 7.32 s            | 23.4 s (23.2-23.6)  | 4.58 s (4.57-4.58)  | 12.0 s (11.9-30.9) | 3.03 s (2.96-3.23) | Unkernel 4.0x (different tools, 1 vs 4 CPUs) | 2500 / 755                         |
| nbody    | 73.0 s / 52.1 s            | 11.6 s (8.27-14.9)  | 11.0 s (10.5-11.6)  | 2.54 s (2.50-5.68) | 8.97 s (8.06-9.34) | Yurt 3.5x                                    | 2316 / 1143                        |
| numpy    | 90.2 s / 65.5 s            | 11.0 s (7.66-14.3)  | 4.68 s (4.67-4.68)  | 1.62 s (1.44-1.96) | 2.07 s (2.02-2.12) | Yurt 1.3x                                    | 2356 / 1327                        |
| compile  | 42.4 s / 104.5 s           | 85 s (52.4-117.2) ⚠ | 32.6 s (32.5-32.8)  | 3.84 s (3.80-4.28) | 29.5 s (29.0-30.3) | Yurt 7.7x                                    | 3080 / 2180                        |

⚠ marks numbers we doubt:

- **The playground's snapshot is stale on this train.** Every Yurt load logged
  `[snapshot] the snapshot's Python set is …yurt_1…, the live index offers
  …yurt_2…; booting the image instead`:
  the package index moved after the train was cut, so the page boots the slim
  image and installs Python, NumPy and Jupyter over the network on every load
  (60-90 s cold) instead of restoring a snapshot (about 4.4 s to a prompt, table
  above). The live site pins the same train, so it should behave the same; that
  could not be checked from here. This dominates the Yurt TTFO rows for nbody
  and numpy, cold and warm.
- Yurt's warm boot (11 and 81 s) depends on whether the `$` prompt is drawn
  before or after the page's Python install; the cold 2.1 s was the slim image's
  prompt before it.
- Yurt's warm compile TTFO includes `pkg install clang` on every load, after the
  Python install, and varied 52-117 s.
- The Yurt page's sandbox has one CPU (`nproc` is 1); the Unkernel page boots
  four. Its shell steady time (12.0 s) is 3x Yurt's own native time (4.08 s);
  the cause is not known.
- One steady shell run on Yurt took 30.9 s (the median is 11.9-12.1 s).

**Bytes transferred** on a cold load (Playwright's response body and header
sizes, so bytes on the wire, page and workers included): Yurt 112-239 MB (the
kernel, the slim image, then the Python set and, for compile, clang from the
package index); Unkernel 9.3 MB to a shell, 22.6-173.9 MB with its packages (its
`apt` traffic goes through the page's `fetch`). A warm Yurt reload still
transferred 63-126 MB (the Python set and clang again); a warm Unkernel reload,
0-15 MB.

**Native download sizes** (artifact sizes of the release files, not a capture):
Yurt CLI tarball for macOS 176.7 MB (precompiled code included), playground
image 94.3 MB, slim image 25.9 MB, the clang package 54.2 MB. Unkernel npm
package 6.5 MB (tarball), Alpine image 4.0 MB; the size of its `apk` packages
was not measured.

### Conclusion

For computation, the gap holds: on the same Mac, compiled wasm on Yurt ran
pure-Python n-body 4.5x (native) and 3.5x (browser) faster than Unkernel's
emulated aarch64 with its JIT, clang 13x and 7.7x faster, and a BusyBox pipeline
3.6x faster natively; NumPy's small multiply was 1.3x (browser) to 8.6x (native)
faster, mostly from interpreter start-up. It does not hold for anything else
measured here. Unkernel boots to a shell in 0.28 s natively against Yurt's 2.5
s, uses 1.5-3x less memory, downloads a tenth of the bytes or less, and keeps
installed packages across sessions; in the browser its shell pipeline (GNU tools
on four CPUs) beat Yurt's (BusyBox on one CPU) by 4x. And the playground's first
output in the browser is today dominated not by compute but by a stale snapshot
that makes every load reinstall Python (60-90 s), which is the first thing to
fix before these browser rows mean what they should.

### Reproduce

The scripts, workloads and raw logs (one JSON line per session, with the load
average) are in
[`benchmarks/unkernel-2026-12-06/`](benchmarks/unkernel-2026-12-06/). The native
log of the first batch (`native-2026-12-06.jsonl`) has a harness bug: its warm
Yurt sessions pulled the image again before starting; those sessions were re-run
(`native-2026-12-06-run2.jsonl`, along with Unkernel's compile, which the first
batch did not finish), and `native-combined.jsonl` is the set the native table
comes from.

```sh
# Node packages for the harness (not part of this repository)
npm install --no-save unkernel@0.3.0-261202-b033dc7 playwright@1.55.0
# Yurt CLI of the train, unpacked; the slim image from install-pinned-artifacts.sh
gh release download desktop-playground-2026.11.24-d1b6f29 -R YurtOS/yurt-playground -p 'yurt-aarch64-apple-darwin.tar.gz'
tar xzf yurt-aarch64-apple-darwin.tar.gz
scripts/install-pinned-artifacts.sh && YURT_INSTALL_SNAPSHOT=1 scripts/install-pinned-artifacts.sh
B=docs/benchmarks/unkernel-2026-12-06
# Native (about 25 min): Yurt cold + 3 warm, then Unkernel cold + 3 warm, per workload
YURT_CLI_DIR=$PWD/yurt/lib/yurt SLIM=$PWD/artifacts/playground-slim.yurtimg \
  WORK=/tmp/ukwork OUT=native.jsonl $B/scripts/run-native.sh
# Browser (about 60 min): the page served locally, then 1 cold + 2 warm per system and workload
deno run -A scripts/serve.ts &   # http://127.0.0.1:4173
WORK=/tmp/ukwork OUT=browser.jsonl $B/scripts/run-browser.sh
node $B/scripts/summarize.mjs native.jsonl; node $B/scripts/summarize.mjs browser.jsonl
```

`YURT_PAGE=https://yurt-playground.pages.dev/?start` points the browser runs at
the live site, and `UNKERNEL_PAGE` at another Unkernel page.

## What is not here

- First-command latency for the native CLI after a boot (after a restore it is
  above), and Jupyter-ready time natively.
- Browser first-visit bytes from a network capture.
- Any other system than Unkernel, run on the same machine with the same
  workload.

Add a row only with its date, train or version, hardware and command.
