/**
 * The package repository the page fetches from (src/package_repo.ts). Under
 * Deno (the build, the local server, the tests) it is read from the
 * environment; in the browser, which has none, it is the default -- unless
 * the build replaced this module with one that holds the configured URL
 * (scripts/serve.ts `packageRepoImports`).
 */
import { packageRepoUrl } from "./package_repo.ts";

export const PACKAGE_REPO_URL: string = packageRepoUrl();

/** Whether this is a server's build: the packages are on the page's own
 * origin, and the image's entry is chosen by id (src/package_repo.ts). */
export const PACKAGE_REPO_BY_ID: boolean = false;
