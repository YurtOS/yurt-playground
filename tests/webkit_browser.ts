/**
 * WebKit for the browser tests, from its own package. The "playwright" pin is
 * also what the site serves to the sandbox, whose Node cannot load 1.63 or
 * later (no `node:inspector`), and the WebKit of that pin runs out of memory
 * cages under many short commands (#468, WebKit bug 314255). To get it:
 * `deno run --allow-all node_modules/playwright-webkit/cli.js install webkit`.
 */
import type { BrowserType } from "playwright";
import { webkit as newer } from "playwright-webkit";

export const webkit = newer as unknown as BrowserType;
