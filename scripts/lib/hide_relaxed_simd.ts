/** Imported first, before the kernel's JS host asks what the engine has. */
import { hideRelaxedSimd } from "./portable_wasm.ts";

hideRelaxedSimd();
