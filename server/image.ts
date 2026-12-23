/**
 * An operator's own image in place of the one the site was built with. What
 * describes the image to the page (its pin, its parts, its line in the list of
 * hashes) is made from the file; what belongs to the site's own image (the
 * slim image, its chunks, the snapshots) is not named.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  IMAGE_NAME,
  type IntegrityManifest,
  SLIM_IMAGE_NAME,
} from "../src/integrity.ts";
import { imagePartResponse } from "../src/site_files.ts";

export type OwnImage = {
  sha256: string;
  /** What `pathname` answers with this image; undefined: as the site does. */
  handle(pathname: string): Promise<Response> | undefined;
};

export async function ownImage(
  path: string,
  distDir: string,
  headers: Record<string, string>,
): Promise<OwnImage> {
  const hash = createHash("sha256");
  for await (const chunk of (await Deno.open(path)).readable) {
    hash.update(chunk);
  }
  const sha256 = hash.digest("hex");
  const read = async (name: string) =>
    JSON.parse(await Deno.readTextFile(join(distDir, name)));
  const pins = await read("pins.json");
  const integrity: IntegrityManifest = await read("integrity.json");
  const { [SLIM_IMAGE_NAME]: _slim, ...files } = integrity.files;
  const described: Record<string, unknown> = {
    "/pins.json": {
      kernelWasm: pins.kernelWasm,
      image: {
        repo: "own",
        rev: "own",
        build: "own",
        path: IMAGE_NAME,
        sha256,
      },
    },
    "/integrity.json": {
      commit: integrity.commit,
      files: { ...files, [IMAGE_NAME]: sha256 },
    },
  };
  return {
    sha256,
    handle(pathname) {
      const body = described[pathname];
      if (body !== undefined) {
        return Promise.resolve(Response.json(body, { headers }));
      }
      return imagePartResponse(pathname.slice(1), IMAGE_NAME, path, headers);
    },
  };
}
