# Build your own service on Yurt

This guide builds a small web service in Python, Go and Rust, runs each in a
Yurt sandbox on your machine, takes a checkpoint of it while it runs, and starts
several copies from that checkpoint. Each copy carries on from where the service
was: the request counter it keeps in memory goes on from the checkpoint.

Everything here uses public downloads only: the `yurtos/yurt` and
`yurtos/yurt-sdk` images on Docker Hub, and the playground image that
`yurt pull` fetches from this repository's releases. Every command of the Docker
path below, up to _Clean up_, was run as written, in this order, on 2026-12-20
(UTC), on an Apple Silicon Mac with Docker in colima, and the output shown is
what it printed (container IDs and the progress of `docker build` and
`cargo-yurt` left out). The Linux install lines, the Go step without the
container and `yurt pull` by URL were run as a user with `sudo` in a clean
Ubuntu 24.04 container, after `apt-get install -y curl sudo`. Your digests,
times, `started_ms` values and release names will differ.

- [1. Set up](#1-set-up)
- [2. A Python service](#2-a-python-service)
- [3. A Go service](#3-a-go-service)
- [4. A Rust service](#4-a-rust-service)
- [Measured times](#measured-times)
- [Things to know](#things-to-know)
- [C and C++](#c-and-c)
- [Clean up](#clean-up)

## 1. Set up

You need Docker (tested with colima on an Apple Silicon Mac; Docker Desktop and
Docker on Linux, arm64 or x86-64, should do as well). The Yurt daemon and the
`yurt` command run in a container of the `yurtos/yurt` image. Make an empty
directory for the project and start the container in it: the directory is
mounted read-only at `/work`, and ports 8080 to 8083 are published so that
`curl` on your machine reaches the sandboxes.

```sh
mkdir yurt-demo && cd yurt-demo
docker pull yurtos/yurt && docker pull yurtos/yurt-sdk
docker run -d --name doc-yurt -v "$PWD:/work:ro" -p 8080-8083:8080-8083 yurtos/yurt
yurt() { docker exec -i -u yurt -w /work doc-yurt yurt "$@"; }
until yurt daemon status >/dev/null 2>&1; do sleep 1; done
yurt pull playground
```

```text
using the playground image from desktop-playground-2026.12.19-8fe11f7 (this CLI's train)
pulling https://github.com/YurtOS/yurt-playground/releases/download/desktop-playground-2026.12.19-8fe11f7/playground.yurtimg
/var/lib/yurt/.yurt/images/playground.yurtimg
compiling node and python3 in the background (log: /var/lib/yurt/.yurt/state/warm.log)
```

That is the output of `yurt` `0.1.3+playground.2026.12.19.8fe11f7` (what
`yurt --version` prints; the `docker pull` lines make sure your cached `latest`
is not an older one). `yurt pull playground` takes the playground image of the
CLI's own train.

The names here start with `doc-` so that they cannot clash with containers or
images of your own. The `yurt` shell function runs the `yurt` command in the
container, in `/work`, so a relative path such as `python/app.py` is the file in
your project directory. Files the container writes (images, checkpoints) stay in
the container, under `/var/lib/yurt`.

**Without the `yurt` container.** The `yurt` command line is also a download,
for macOS (Apple Silicon) and Debian or Ubuntu, from the
[latest release](https://github.com/YurtOS/yurt-playground/releases/latest); the
daemon starts itself. On macOS, follow _Command line_ under _Run it on your
machine_ on [play.yurtos.com](https://play.yurtos.com/#install). On Linux, with
`curl` and `sudo`:

```sh
curl -fLO https://github.com/YurtOS/yurt-playground/releases/latest/download/yurt-$(uname -m)-unknown-linux-gnu.deb
sudo apt install ./yurt-$(uname -m)-unknown-linux-gnu.deb
yurt pull playground
```

With it, skip the `docker run` line and the shell function and run the `yurt`
commands in your project directory; write the checkpoints to a directory of
yours instead of `/var/lib/yurt`. The Python service then needs nothing else. Go
and Rust still use Docker to build and package: the Rust build runs in the
`yurtos/yurt-sdk` container, and both images are written by `docker build`. For
Go, copy the program straight into the image directory,
`mkdir go/image && yurt cp go-build:/home/user/counter/server go/image/server`,
in place of the `yurt cp` and `docker cp` lines. The rest of this guide uses the
container.

## 2. A Python service

The service answers every request with the number of requests it has had and the
time it started:

```sh
mkdir python
cat > python/app.py <<'EOF'
import http.server, time

START = int(time.time() * 1000)
count = 0


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        global count
        count += 1
        body = f"python count={count} started_ms={START}\n".encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


http.server.HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
EOF
```

**Make an image.** Start a sandbox from the playground image (BusyBox, Python
3.14, the `pkg` package manager), copy the program in, and save the sandbox's
disk as an image of its own with `yurt commit`:

```sh
yurt run -d --name py-build playground sleep 1d
yurt cp python/app.py py-build:/home/user/app.py
yurt commit py-build py-server
yurt rm py-build
```

```text
py-build
py-server: /var/lib/yurt/.yurt/images/py-server.yurtimg (sha256 d5e124b3dfc0114f0c96c40251235b08096a74a7700e026c4486e0edfd514e23)
py-build
```

**Run it.** `-p 0.0.0.0:8080:8080` publishes the sandbox's port 8080 on the
container's port 8080, which `docker run -p` published on your machine:

```sh
yurt run -d --name py -p 0.0.0.0:8080:8080 py-server python3 /home/user/app.py
until curl -sf localhost:8080; do sleep 1; done
curl -s localhost:8080
curl -s localhost:8080
```

```text
py
python count=1 started_ms=1797750533700
python count=2 started_ms=1797750533700
python count=3 started_ms=1797750533700
```

`yurt pull` starts compiling `node` and `python3` in the background (its output
says so), and the first answer came 2.1 s after `yurt run` in a new container.

**Checkpoint it, and start three copies.** `yurt checkpoint` writes the running
sandbox (its memory, its processes and its disk) to a file and leaves it
running. Each `yurt restore` starts a new sandbox from that file:

```sh
yurt checkpoint py /var/lib/yurt/py.ckpt
yurt rm py
for p in 8081 8082 8083; do yurt restore --name py-$p -p 0.0.0.0:$p:8080 /var/lib/yurt/py.ckpt; done
for p in 8081 8082 8083; do curl -s localhost:$p; done
curl -s localhost:8081
```

```text
checkpoint of py written to /var/lib/yurt/py.ckpt
py
py-8081
py-8082
py-8083
python count=4 started_ms=1797750533700
python count=4 started_ms=1797750533700
python count=4 started_ms=1797750533700
python count=5 started_ms=1797750533700
```

Every copy answers `count=4` with the same `started_ms`: it is the program that
answered the first three requests, carrying on from its memory at the
checkpoint. The copies are separate from then on: a second request to one of
them is its `count=5`, and the others do not see it.

```sh
yurt rm py-8081 py-8082 py-8083
```

## 3. A Go service

Go programs for Yurt are built by Yurt's own Go, a package you install in a
sandbox. The program is then copied out and packaged in an image of its own,
`FROM scratch`: that image holds just the program, not a copy of the build
sandbox's disk with the Go toolchain in it.

```sh
mkdir go
cat > go/main.go <<'EOF'
package main

import (
	"fmt"
	"net/http"
	"sync/atomic"
	"time"
)

var count int64
var start = time.Now().UnixMilli()

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt64(&count, 1)
		fmt.Fprintf(w, "go count=%d started_ms=%d\n", n, start)
	})
	if err := http.ListenAndServe("0.0.0.0:8080", nil); err != nil {
		panic(err)
	}
}
EOF
cat > go/go.mod <<'EOF'
module counter

go 1.22
EOF
```

**Build it in a sandbox.** `pkg` needs root, which the sandbox's user gets with
`sudo` (no password):

```sh
yurt run -d --name go-build playground sleep 1d
yurt exec go-build sudo pkg update
yurt exec go-build sudo pkg install go
yurt exec go-build mkdir /home/user/counter
yurt cp go/main.go go-build:/home/user/counter/main.go
yurt cp go/go.mod go-build:/home/user/counter/go.mod
yurt exec -w /home/user/counter go-build go build -o server .
yurt cp go-build:/home/user/counter/server /var/lib/yurt/go-server
yurt rm go-build
```

```text
go-build
updated official
install go 1.28.0-devel-yurt_6
go-build
```

`go build` prints nothing; it took 98 s in the run of _Measured times_, as the
first build in a sandbox compiles Go's standard library too.

**Package it.** The image is the program at `/usr/local/bin/server` and the two
files that name its user. `yurt cp` does not keep the program's execute
permission, so `chmod` gives it back; without it, the sandbox does not boot
(`executable not found in sandbox rootfs: /usr/local/bin/server: EACCES`).
`docker build --platform linux/wasm32` writes it, and `yurt image import` reads
what `docker save` writes:

```sh
mkdir go/image
docker cp doc-yurt:/var/lib/yurt/go-server go/image/server
chmod 755 go/image/server
printf 'root:x:0:0:root:/root:/usr/local/bin/server\n' > go/image/passwd
printf 'root:x:0:\n' > go/image/group
printf 'FROM scratch\nCOPY passwd group /etc/\nCOPY server /usr/local/bin/\n' > go/image/Dockerfile
docker build --platform linux/wasm32 -t doc-go-server go/image
docker save doc-go-server | yurt image import -t go-server -
```

`docker build` shows its progress; the import prints:

```text
imported sha256:714e83de04b9a31ca0277c0e970d25defbd1f993eb27bc85d19333bf2c308466 as go-server
/var/lib/yurt/.yurt/images/go-server.yurtimg
```

**Run it, checkpoint it, restore it.** `--init` boots the program as the
sandbox's only process, its pid 1, with no shell or services around it. `--init`
implies `-d`; the program's output is in `yurt logs`:

```sh
yurt run --name go -p 0.0.0.0:8080:8080 --init /usr/local/bin/server go-server
until curl -sf localhost:8080; do sleep 0.2; done
curl -s localhost:8080
curl -s localhost:8080
yurt checkpoint go /var/lib/yurt/go.ckpt
yurt rm go
for p in 8081 8082 8083; do yurt restore --name go-$p -p 0.0.0.0:$p:8080 /var/lib/yurt/go.ckpt; done
for p in 8081 8082 8083; do curl -s localhost:$p; done
yurt rm go-8081 go-8082 go-8083
```

```text
go
go count=1 started_ms=1797750649897
go count=2 started_ms=1797750649897
go count=3 started_ms=1797750649897
checkpoint of go written to /var/lib/yurt/go.ckpt
go
go-8081
go-8082
go-8083
go count=4 started_ms=1797750649897
go count=4 started_ms=1797750649897
go count=4 started_ms=1797750649897
go-8081
go-8082
go-8083
```

**Note (2026-12-20): a restore may be refused after `go build`.** Building Go in
the container can make the daemon overestimate the memory each sandbox needs; a
later restore, such as the third copy here, is then refused with an error that
says `host is full (memory)`. Not every run hits it. This is a known defect,
being fixed. Restarting the container resets the estimate, and its images and
checkpoints stay:

```sh
docker restart doc-yurt
until yurt daemon status >/dev/null 2>&1; do sleep 1; done
```

## 4. A Rust service

Rust programs are built on your machine with the `yurtos/yurt-sdk` image and its
`cargo-yurt`. This server reads its port from the environment (`PORT`, 8080 if
unset), which is how an `--init` program takes its settings (see
[Things to know](#things-to-know)).

```sh
mkdir -p rust/src
cat > rust/Cargo.toml <<'EOF'
[package]
name = "server"
version = "0.1.0"
edition = "2021"

[dependencies]
EOF
cat > rust/src/main.rs <<'EOF'
use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::{SystemTime, UNIX_EPOCH};

fn main() {
    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".to_string());
    let listener = TcpListener::bind(format!("0.0.0.0:{port}")).expect("bind");
    let start = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
    let mut count: u64 = 0;
    for stream in listener.incoming() {
        let mut stream = match stream {
            Ok(stream) => stream,
            Err(_) => continue,
        };
        let mut request = [0u8; 2048];
        let _ = stream.read(&mut request);
        count += 1;
        let body = format!("rust count={count} started_ms={start}\n");
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes());
    }
}
EOF
```

**Build and package it.** The program is
`rust/target/wasm32-yurt-linux-musl/release/server.wasm`; `--user` keeps the
files it writes yours:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/rust:/src" yurtos/yurt-sdk cargo-yurt build --release
mkdir rust/image
cp rust/target/wasm32-yurt-linux-musl/release/server.wasm rust/image/server
printf 'root:x:0:0:root:/root:/usr/local/bin/server\n' > rust/image/passwd
printf 'root:x:0:\n' > rust/image/group
printf 'FROM scratch\nCOPY passwd group /etc/\nCOPY server /usr/local/bin/\n' > rust/image/Dockerfile
docker build --platform linux/wasm32 -t doc-rust-server rust/image
docker save doc-rust-server | yurt image import -t rust-server -
```

After `cargo-yurt`'s and `docker build`'s progress, the import prints:

```text
imported sha256:7ba3ee6437596314bb6c3b76cb2ca377cb62b5235c964d346bc36d898592afaa as rust-server
/var/lib/yurt/.yurt/images/rust-server.yurtimg
```

**Run it, checkpoint it, restore it:**

```sh
yurt run --name rust -p 0.0.0.0:8080:8080 --init /usr/local/bin/server rust-server
until curl -sf localhost:8080; do sleep 0.2; done
curl -s localhost:8080
curl -s localhost:8080
yurt checkpoint rust /var/lib/yurt/rust.ckpt
yurt rm rust
for p in 8081 8082 8083; do yurt restore --name rust-$p -p 0.0.0.0:$p:8080 /var/lib/yurt/rust.ckpt; done
for p in 8081 8082 8083; do curl -s localhost:$p; done
yurt rm rust-8081 rust-8082 rust-8083
```

```text
rust
rust count=1 started_ms=1797750654949
rust count=2 started_ms=1797750654949
rust count=3 started_ms=1797750654949
checkpoint of rust written to /var/lib/yurt/rust.ckpt
rust
rust-8081
rust-8082
rust-8083
rust count=4 started_ms=1797750654949
rust count=4 started_ms=1797750654949
rust count=4 started_ms=1797750654949
rust-8081
rust-8082
rust-8083
```

## Measured times

Measured on 2026-12-20 (UTC), in a run of this guide's commands: on an Apple
Silicon Mac (arm64), in Docker (colima, 6 CPUs, 12 GiB), with the released
images `yurtos/yurt:latest` (yurt 0.1.3+playground.2026.12.19.8fe11f7) and
`yurtos/yurt-sdk:latest` (SDK 0.0.55, Rust 1.100.1). "First answer" runs from
`yurt run` to the first HTTP answer, in a new container, and "restore" from
`yurt restore` to the restored copy's first answer, for each of three copies:
each time was taken by running the command, then `curl` in a loop until the
service answered. That answering `curl` is a request like any other, so it
counts toward the service's request counter.

| Service                          | Build                                                                                | First answer | Checkpoint      | Restore (3 copies) |
| -------------------------------- | ------------------------------------------------------------------------------------ | ------------ | --------------- | ------------------ |
| Python (`yurt commit`, `run -d`) | 5.9 s (sandbox, copy, commit)                                                        | 2.1 s        | 0.30 s, 49.6 MB | 0.54-0.64 s        |
| Go (`FROM scratch`, `--init`)    | 1 min 53 s: `pkg update` 3.0 s, `pkg install go` 12.4 s, `go build` 98 s             | 1.6 s        | 0.33 s, 22.5 MB | 0.21-0.23 s        |
| Rust (`FROM scratch`, `--init`)  | 3.9 s `cargo-yurt build` (with the container's start), 0.3 s `docker build` + import | 0.22 s       | 0.05 s, 0.8 MB  | 0.09-0.10 s        |

## Things to know

- **An `--init` program gets no arguments.** `yurt run --init PATH IMAGE` boots
  `PATH` with no arguments but its own name, and a command after the image is
  refused. The image's `Entrypoint`, `Cmd` and `Env` are not used either. Pass
  settings with `-e`, which does reach the program:

  ```sh
  yurt run --name rust-args --init /usr/local/bin/server rust-server --port 9000
  yurt run --name rust-env -e PORT=9000 -p 0.0.0.0:8083:9000 --init /usr/local/bin/server rust-server
  until curl -sf localhost:8083; do sleep 0.2; done
  yurt rm rust-env
  ```

  ```text
  yurt: --init boots one program as pid 1: there is no shell to run a command in, and no terminal
  rust-env
  rust count=1 started_ms=1797750655507
  rust-env
  ```

  A program started without `--init` (`yurt run -d IMAGE COMMAND ARGS...`, as
  the Python service is) takes its arguments as usual.
- **`yurt rm` removes a running sandbox at once.** A sandbox has no stopped
  state; `yurt rm -f` does the same.
- **A program's first start in a new container is slower.** The Go service's
  first answer took 1.6 s in a new container and 0.18 s in one that had run it
  before.
- **The playground image's sandboxes can be checkpointed.** The Python service
  above runs in a sandbox of the playground image, with its init and shell, and
  its checkpoint and restores work.
- **An image by URL.** `yurt pull` also takes a `.yurtimg` URL, for example the
  playground image of the newest release:

  ```sh
  yurt pull https://github.com/YurtOS/yurt-playground/releases/latest/download/playground.yurtimg
  ```
- **What a checkpoint refuses.** A checkpoint is refused, with the reason, while
  a connection inside the sandbox is open (a request from outside, through `-p`,
  is fine once it is answered) or while the sandbox uses something it cannot
  capture yet; `yurt checkpoint --help` lists them.

## C and C++

The [`yurtos/yurt-sdk`](https://hub.docker.com/r/yurtos/yurt-sdk) page on Docker
Hub shows how to build C and C++ programs with `yurt-cc` and `yurt-c++` (and
projects with a `make`-based build), and packages a server the same way as the
Go and Rust services above.

## Clean up

```sh
docker rm -f doc-yurt
docker rmi doc-go-server doc-rust-server
```

`docker rmi yurtos/yurt yurtos/yurt-sdk` removes the two images too, and
`cd .. && rm -rf yurt-demo` the project directory.
