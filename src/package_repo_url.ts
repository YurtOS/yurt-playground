/**
 * The package repository the page fetches from (src/package_repo.ts). Under
 * Deno (the build, the local server, the tests) it is read from the
 * environment; in the browser, which has none, it is the default -- unless
 * the build replaced this module with one that holds the configured URL
 * (scripts/serve.ts `packageRepoImports`).
 */
import { packageRepoUrl } from "./package_repo.ts";

export const PACKAGE_REPO_URL: string = packageRepoUrl();

/** Whether this is the page a self-hosted server serves (`build-static.ts
 * --server`): the packages are on its own origin, the image's entry is chosen
 * by id (src/package_repo.ts), and nothing that needs another host is offered
 * (src/csp.ts, scripts/lib/server_page.ts). */
export const SERVER_PAGE: boolean = false;
