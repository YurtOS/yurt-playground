// The chunked slim image from its image release (yurtos-kernel#5615 PR 5):
// the release's archive read and installed with no cargo
// (scripts/install-image-chunks.ts), the pinned and the kept trains'
// chunks installed by scripts/install-pinned-artifacts.sh, and published by
// the static build (publishImageChunks) under both index names.
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  installChunkTar,
  keptImageChunkPins,
  readChunkTar,
} from "../scripts/install-image-chunks.ts";
import { publishImageChunks } from "../scripts/build-static.ts";
import { parsePins } from "../src/pins.ts";
import { IMAGE_CHUNKS_DIR } from "../src/image_chunk_paths.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
    ),
  ].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A chunked image as the producer lays it out: an index naming its
 * chunks by sha256 (only the framing the site checks is real). */
async function chunkedImage(seed: string) {
  const chunks = [`${seed} one`, `${seed} two`].map((text) =>
    new TextEncoder().encode(text)
  );
  const names = await Promise.all(chunks.map(sha256Hex));
  const index = new Uint8Array(80 + chunks.length * 48);
  index.set(new TextEncoder().encode("YURTCHNK"));
  new DataView(index.buffer).setUint32(56, chunks.length, true);
  for (const [i, chunk] of chunks.entries()) {
    index.set(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", chunk as Uint8Array<ArrayBuffer>),
      ),
      80 + i * 48 + 16,
    );
  }
  const members: [string, Uint8Array][] = [
    ["index", index],
    ...chunks.map((c, i) => [`chunks/${names[i]}`, c] as [string, Uint8Array]),
  ];
  return { pin: await sha256Hex(index), index, members, names };
}

/** A ustar archive of `members`, as scripts/image-chunks-assets.sh (in
 * yurt-ports) writes it; `type` bends the first member's typeflag. */
function ustar(members: [string, Uint8Array][], type = "0"): Uint8Array {
  const blocks: Uint8Array[] = [];
  const text = new TextEncoder();
  for (const [i, [name, bytes]] of members.entries()) {
    const header = new Uint8Array(512);
    header.set(text.encode(name), 0);
    header.set(text.encode("0000644\0"), 100);
    header.set(text.encode("0000000\0"), 108);
    header.set(text.encode("0000000\0"), 116);
    header.set(
      text.encode(bytes.byteLength.toString(8).padStart(11, "0")),
      124,
    );
    header.set(text.encode("00000000000\0"), 136);
    header.set(text.encode(i === 0 ? type : "0"), 156);
    header.set(text.encode("ustar\0" + "00"), 257);
    header.fill(0x20, 148, 156);
    const sum = header.reduce((a, b) => a + b, 0);
    header.set(text.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    blocks.push(header);
    const body = new Uint8Array(Math.ceil(bytes.byteLength / 512) * 512);
    body.set(bytes);
    blocks.push(body);
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.byteLength, 0));
  let at = 0;
  for (const block of blocks) {
    out.set(block, at);
    at += block.byteLength;
  }
  return out;
}

Deno.test("the release's chunk archive is read strictly", async () => {
  const image = await chunkedImage("a");
  const read = readChunkTar(ustar(image.members));
  assertEquals([...read.keys()], image.members.map(([name]) => name));
  assertEquals(read.get("index"), image.index);
  const bad: [string, Uint8Array][] = [
    ["another name", ustar([...image.members, ["etc/passwd", image.index]])],
    ["a path out", ustar([...image.members, ["chunks/../x", image.index]])],
    ["a link", ustar(image.members, "2")],
    ["a directory", ustar(image.members, "5")],
    ["a duplicate", ustar([...image.members, image.members[1]])],
    ["no index", ustar(image.members.slice(1))],
    ["no end", ustar(image.members).subarray(0, 512 * 5)],
  ];
  for (const [why, tar] of bad) {
    assertThrows(() => readChunkTar(tar), Error, undefined, why);
  }
});

Deno.test("the archive installs only when it checks against the pin, and is kept", async () => {
  const root = await Deno.makeTempDir();
  try {
    const image = await chunkedImage("b");
    const tar = join(root, "slim.chunks.tar");
    await Deno.writeFile(tar, ustar(image.members));
    const outRoot = join(root, "image-chunks");
    const summary = await installChunkTar({ tar, pin: image.pin, outRoot });
    assertEquals(summary.files, 3);
    assertEquals(
      await Deno.readFile(join(outRoot, image.pin, "chunks", image.names[0])),
      image.members[1][1],
    );
    // Installed and good: kept, even with the archive gone.
    await Deno.remove(tar);
    await installChunkTar({ tar, pin: image.pin, outRoot });
    // Another pin: refused, nothing left behind.
    const other = await chunkedImage("c");
    await Deno.writeFile(tar, ustar(image.members));
    await assertRejects(() =>
      installChunkTar({ tar, pin: other.pin, outRoot })
    );
    // A chunk missing from the archive: refused.
    await Deno.writeFile(tar, ustar(other.members.slice(0, 2)));
    await assertRejects(() =>
      installChunkTar({ tar, pin: other.pin, outRoot })
    );
    // A chunk under another chunk's name: refused.
    await Deno.writeFile(
      tar,
      ustar([
        other.members[0],
        [other.members[1][0], other.members[2][1]],
        other.members[2],
      ]),
    );
    await assertRejects(() =>
      installChunkTar({ tar, pin: other.pin, outRoot })
    );
    const left = [];
    for await (const entry of Deno.readDir(outRoot)) left.push(entry.name);
    assertEquals(left, [image.pin]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("keptImageChunks: well-formed entries in order, without the current pin or a repeat", () => {
  const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64);
  const entry = (chunkIndex: unknown, release: unknown = "r") => ({
    chunkIndex,
    releaseRepo: "YurtOS/yurt-ports",
    release,
  });
  const warned: string[] = [];
  assertEquals(
    keptImageChunkPins(
      [
        entry(b),
        entry(a),
        entry("B".repeat(64)),
        entry(c, 7),
        entry(b),
        {
          ...entry(c),
          releaseRepo: "../x",
        },
        null,
        entry(c),
      ],
      a,
      (m) => warned.push(m),
    ).map((k) => k.chunkIndex),
    [b, c],
  );
  assertEquals(warned.length, 4);
  assertEquals(keptImageChunkPins(undefined, a), []);
  assertEquals(keptImageChunkPins("x", a, () => {}), []);
  // pins.json carries it as written: a malformed list never fails a boot.
  const pin = { repo: "r", rev: "v", build: "b", path: "p", sha256: "a" };
  assertEquals(
    parsePins({ kernelWasm: pin, image: pin, keptImageChunks: "x" })
      .keptImageChunks,
    "x",
  );
});

Deno.test("the build publishes the pinned and kept chunks under both index names, and needs the pinned ones", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifacts = join(root, "artifacts");
    const dist = join(root, "dist");
    const current = await chunkedImage("now");
    const kept = await chunkedImage("then");
    const gone = await chunkedImage("gone");
    for (const image of [current, kept]) {
      const tar = join(root, `${image.pin}.tar`);
      await Deno.writeFile(tar, ustar(image.members));
      await installChunkTar({
        tar,
        pin: image.pin,
        outRoot: join(artifacts, IMAGE_CHUNKS_DIR),
      });
    }
    const pin = { repo: "r", rev: "v", build: "b", path: "p", sha256: "a" };
    const keptEntry = (chunkIndex: string) => ({
      chunkIndex,
      releaseRepo: "YurtOS/yurt-ports",
      release: "old",
    });
    const pins = parsePins({
      kernelWasm: pin,
      image: pin,
      browserImage: { ...pin, chunkIndex: current.pin },
      keptImageChunks: [keptEntry(kept.pin), keptEntry(gone.pin)],
    });
    const warned: string[] = [];
    const published = await publishImageChunks(
      artifacts,
      dist,
      pins,
      (m) => warned.push(m),
    );
    assertEquals(published, [current.pin, kept.pin]);
    assertEquals(warned.length, 1);
    assert(warned[0].includes(gone.pin));
    for (const image of [current, kept]) {
      const served = join(dist, IMAGE_CHUNKS_DIR, image.pin);
      assertEquals(
        await Deno.readFile(join(served, "chunk-index")),
        image.index,
      );
      assertEquals(await Deno.readFile(join(served, "index")), image.index);
      for (const name of image.names) {
        await Deno.stat(join(served, "chunks", name));
      }
    }
    await assertRejects(
      () =>
        publishImageChunks(
          artifacts,
          join(root, "dist2"),
          parsePins({
            kernelWasm: pin,
            image: pin,
            browserImage: { ...pin, chunkIndex: gone.pin },
          }),
          () => {},
        ),
      Error,
      "not installed",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/** install-pinned-artifacts.sh over a fixture tree (its scripts and src
 * are this checkout's), with a `gh` that serves each release asset as its
 * name's bytes, and `chunks` as each release's playground-slim.chunks.tar
 * (a release missing from it answers 404). */
async function installWith(
  extra: Record<string, unknown>,
  chunks: Record<string, Uint8Array>,
  env: Record<string, string> = {},
  runs = 1,
) {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(root, "artifacts"));
    await Deno.mkdir(join(root, "public/demo"), { recursive: true });
    await Deno.mkdir(join(root, "bin"));
    await Deno.mkdir(join(root, "releases"));
    await Deno.symlink(join(repoRoot, "scripts"), join(root, "scripts"));
    await Deno.symlink(join(repoRoot, "src"), join(root, "src"));
    for (const [release, tar] of Object.entries(chunks)) {
      await Deno.writeFile(join(root, "releases", release), tar);
    }
    const text = new TextEncoder();
    const pin = async (asset: string) => ({
      release: "r",
      sha256: await sha256Hex(text.encode(asset)),
    });
    await Deno.writeTextFile(
      join(root, "artifacts/pins.json"),
      JSON.stringify({
        kernelWasm: await pin("kernel-wasm.wasm"),
        image: await pin("playground-image.yurtimg"),
        pythonSeal: await pin("python3-seal.wasm"),
        ...extra,
      }),
    );
    // gh release download TAG --repo R --pattern P --dir D --clobber
    await Deno.writeTextFile(
      join(root, "bin/gh"),
      `#!/usr/bin/env bash
tag=$3; pattern=$7; dir=$9; mkdir -p "$dir"
case $pattern in
  playground-slim.chunks.tar)
    echo "$tag" >> "${root}/chunk-downloads"
    [ -f "${root}/releases/$tag" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }
    cp "${root}/releases/$tag" "$dir/$pattern" ;;
  *) printf '%s' "$pattern" > "$dir/$pattern" ;;
esac
`,
    );
    await Deno.chmod(join(root, "bin/gh"), 0o755);
    let out!: Deno.CommandOutput;
    for (let run = 0; run < runs; run++) {
      out = await new Deno.Command("bash", {
        args: [join(root, "scripts/install-pinned-artifacts.sh")],
        cwd: repoRoot,
        env: {
          PATH: `${join(root, "bin")}:${Deno.env.get("PATH")}`,
          // The deploy job sets this for its own install step; a case gets
          // it only when it asks, so the job's env cannot leak in.
          YURT_INSTALL_KEPT_IMAGE_CHUNKS: "",
          ...env,
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (out.code !== 0) break;
    }
    const downloads = (await Deno.readTextFile(join(root, "chunk-downloads"))
      .catch(() => "")).split("\n").filter((l) => l);
    const installed: string[] = [];
    await Deno.stat(join(root, "artifacts", IMAGE_CHUNKS_DIR)).then(
      async () => {
        for await (
          const entry of Deno.readDir(join(root, "artifacts", IMAGE_CHUNKS_DIR))
        ) installed.push(entry.name);
      },
      () => {},
    );
    return {
      code: out.code,
      stderr: new TextDecoder().decode(out.stderr),
      installed: installed.sort(),
      downloads,
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("the installer fetches the pinned chunks from the image release and fails closed", async () => {
  const current = await chunkedImage("now");
  const slim = (chunkIndex: string) => ({
    browserImage: {
      repo: "YurtOS/yurt-ports",
      rev: "v",
      build: "b",
      path: "p",
      releaseRepo: "YurtOS/yurt-ports",
      release: "image-now",
      sha256: "0".repeat(64),
      chunkIndex,
    },
  });
  // (The slim image itself is fetched first; the stub serves it as its
  // name, so its sha256 must be that.)
  const slimSha = await sha256Hex(
    new TextEncoder().encode("playground-slim.yurtimg"),
  );
  const pins = (chunkIndex: string, more: Record<string, unknown> = {}) => {
    const value = slim(chunkIndex);
    value.browserImage.sha256 = slimSha;
    return { ...value, ...more };
  };
  const ok = await installWith(
    pins(current.pin),
    {
      "image-now": ustar(current.members),
    },
    {},
    2,
  );
  assertEquals(ok.code, 0, ok.stderr);
  assertEquals(ok.installed, [current.pin]);
  // Installed and checking: the second run downloads nothing.
  assertEquals(ok.downloads, ["image-now"]);
  // The release's index is not the pin: the install fails.
  const other = await chunkedImage("other");
  const wrong = await installWith(pins(other.pin), {
    "image-now": ustar(current.members),
  });
  assert(wrong.code !== 0, wrong.stderr);
  assertEquals(wrong.installed.filter((n) => !n.startsWith(".")), []);
  // No archive in the release: the install fails.
  const missing = await installWith(pins(current.pin), {});
  assert(missing.code !== 0, missing.stderr);
});

Deno.test("the installer keeps earlier trains' chunks, and one it cannot is only a warning", async () => {
  const current = await chunkedImage("now");
  const kept = await chunkedImage("then");
  const gone = await chunkedImage("gone");
  const slimSha = await sha256Hex(
    new TextEncoder().encode("playground-slim.yurtimg"),
  );
  const entry = (chunkIndex: string, release: string) => ({
    chunkIndex,
    releaseRepo: "YurtOS/yurt-ports",
    release,
  });
  const pinsWithKept = {
    browserImage: {
      repo: "YurtOS/yurt-ports",
      rev: "v",
      build: "b",
      path: "p",
      releaseRepo: "YurtOS/yurt-ports",
      release: "image-now",
      sha256: slimSha,
      chunkIndex: current.pin,
    },
    keptImageChunks: [
      entry(kept.pin, "image-then"),
      entry(gone.pin, "image-gone"),
      { chunkIndex: 7 },
    ],
  };
  const releases = {
    "image-now": ustar(current.members),
    "image-then": ustar(kept.members),
  };
  // Only the deploy fetches the kept ones.
  const ci = await installWith(pinsWithKept, releases);
  assertEquals(ci.code, 0, ci.stderr);
  assertEquals(ci.installed, [current.pin]);
  const run = await installWith(pinsWithKept, releases, {
    YURT_INSTALL_KEPT_IMAGE_CHUNKS: "1",
  });
  assertEquals(run.code, 0, run.stderr);
  assertEquals(run.installed, [current.pin, kept.pin].sort());
  assert(run.stderr.includes(`WARNING: the kept image chunks ${gone.pin}`));
});

Deno.test("a train pins the release's chunk index and keeps the previous trains' (scripts/lib/image-chunks-pin.sh)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(64));
    const slim = (release: string, chunkIndex?: string) => ({
      repo: "YurtOS/yurt-ports",
      releaseRepo: "YurtOS/yurt-ports",
      release,
      sha256: "0".repeat(64),
      ...(chunkIndex === undefined ? {} : { chunkIndex }),
    });
    const kept = (chunkIndex: string, release: string) => ({
      chunkIndex,
      releaseRepo: "YurtOS/yurt-ports",
      release,
    });
    const run = async (
      old: Record<string, unknown>,
      next: unknown,
      chunk: string,
    ) => {
      await Deno.writeTextFile(join(dir, "pins.json"), JSON.stringify(old));
      const out = await new Deno.Command("bash", {
        args: [
          "-c",
          'source "$1"; image_chunks_pins "$2" "$3" "$4"',
          "bash",
          join(repoRoot, "scripts/lib/image-chunks-pin.sh"),
          join(dir, "pins.json"),
          JSON.stringify(next),
          chunk,
        ],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      return JSON.parse(new TextDecoder().decode(out.stdout));
    };
    // The first train with chunks: nothing earlier to keep.
    assertEquals(await run({ browserImage: slim("t0") }, slim("t1"), a), {
      browserImage: slim("t1", a),
      keptImageChunks: [],
    });
    // The next keeps the previous one, newest first, at most two, and
    // drops a malformed entry.
    assertEquals(
      await run(
        {
          browserImage: slim("t3", c),
          keptImageChunks: [kept(b, "t2"), { chunkIndex: 7 }, kept(a, "t1")],
        },
        slim("t4"),
        d,
      ),
      {
        browserImage: slim("t4", d),
        keptImageChunks: [kept(c, "t3"), kept(b, "t2")],
      },
    );
    // A resumed train (the pins already its own) keeps the same list.
    assertEquals(
      await run(
        { browserImage: slim("t4", d), keptImageChunks: [kept(c, "t3")] },
        slim("t4"),
        d,
      ),
      { browserImage: slim("t4", d), keptImageChunks: [kept(c, "t3")] },
    );
    // An image release without chunks pins none, and still keeps the last.
    assertEquals(
      await run({ browserImage: slim("t4", d) }, slim("t5"), ""),
      { browserImage: slim("t5"), keptImageChunks: [kept(d, "t4")] },
    );
    // No slim image: no browserImage.
    assertEquals(
      (await run({ browserImage: slim("t4", d) }, null, a)).browserImage,
      null,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
