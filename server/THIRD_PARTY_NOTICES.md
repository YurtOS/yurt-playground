# Third-party notices

This file belongs to the container image `yurtos/yurt-server`, for both of its
architectures (linux/amd64 and linux/arm64). It says which software of others
the image holds, under which license, and where the source and the license texts
are. In the image it is in `/usr/share/doc/yurt-server/`, with:

- `LICENSE`: the Apache License 2.0, for Yurt's own code.
- `THIRD_PARTY_SOURCES.md`: every component of the sandbox, from the release
  train the image was built from.
- `licenses/`: the license texts of those components.

If you pass the image on, pass these on with it, and see "Copyleft" below.

## The sandbox

The server sends the browser a kernel, disk images and the snapshot of a
sandbox. `THIRD_PARTY_SOURCES.md` lists what is in them: the image also holds
the parts it names "full image", "slim image" and "desktop snapshot".

**Copyleft.** Some of these programs are under the GPL, LGPL or MPL, such as
BusyBox (GPL-2.0-only) and GNU make (GPL-3.0-or-later). Their source, with
Yurt's patches and build recipes, is in the release that
`THIRD_PARTY_SOURCES.md` belongs to: `gpl-sources-<train>` at
<https://github.com/YurtOS/yurt-playground/releases?q=gpl-sources-playground>.
Whoever passes the image on must make that source available too.

`licenses/` comes from the image `yurtos/yurt` of the same release train (of the
last full one, for a train of the page alone), whose programs are these compiled
ahead of time. It therefore also holds texts for Yurt's programs for Linux,
which are not in this image. The Python packages of the sandbox carry their own
license files, in their `*.dist-info` directories.

## The page

| Component                                    | License      | Copyright                                                                                                                                                                                         |
| -------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@xterm/xterm` 5.5.0                         | MIT          | 2017-2019 The xterm.js authors (https://github.com/xtermjs/xterm.js); 2014-2016 SourceLair Private Company (https://www.sourcelair.com); 2012-2013 Christopher Jeffrey (https://github.com/chjj/) |
| `@xterm/addon-fit` 0.10.0                    | MIT          | 2019 The xterm.js authors (https://github.com/xtermjs/xterm.js)                                                                                                                                   |
| `fzstd` 0.1.1                                | MIT          | 2020 Arjun Barrett                                                                                                                                                                                |
| `hash-wasm` 4.12.0                           | MIT          | 2020 Dani Biró                                                                                                                                                                                    |
| JupyterLite, JupyterLab and what they bundle | BSD-3-Clause | Project Jupyter Contributors; the packages they bundle, with their licenses, are in `/app/dist/jupyter/`, in the files named `third-party-licenses.json`                                          |

Two of the packages JupyterLab bundles are not under a permissive license, and
are unchanged: `elkjs` 0.9.3 (EPL-2.0, source:
<https://github.com/kieler/elkjs/tree/0.9.3>) and the Font Awesome Free 5.15.4
icons (CC-BY-4.0, its fonts OFL-1.1, <https://fontawesome.com>). `dompurify`,
offered under MPL-2.0 or Apache-2.0, is used under Apache-2.0.

The text of the MIT license is in `licenses/MIT.txt`, and that of the BSD
license in `licenses/BSD-3-Clause.txt`.

## The server

The server's own code is Yurt's. It runs on the image
`denoland/deno:distroless-2.7.14`, unchanged:

- **Deno 2.7.14** (`/bin/deno`): MIT, copyright 2018-2026 the Deno authors.
  Source: <https://github.com/denoland/deno/tree/v2.7.14>. It includes V8
  (BSD-3-Clause, copyright 2006-2011 the V8 project authors) and Rust crates,
  listed in the `Cargo.lock` of that source.
- **tini** (`/tini`): MIT, copyright 2015 Thomas Orozco. Source:
  <https://github.com/krallin/tini>.
- **Debian 13 packages**, among them the GNU C library (LGPL-2.1-or-later) and
  the GCC runtime libraries (GPL-3.0 with the GCC runtime library exception).
  Each one's terms are in `/usr/share/doc/<package>/copyright`, the common texts
  in `/usr/share/common-licenses/`, and its version in
  `/var/lib/dpkg/status.d/`. Debian keeps the source of every version at
  <https://snapshot.debian.org>.

We did not list the Rust crates in Deno one by one: Deno publishes no such list
with its image.
