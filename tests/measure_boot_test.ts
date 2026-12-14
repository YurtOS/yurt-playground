import { assertEquals } from "@std/assert";
import { rendererMiBFromPs } from "../scripts/measure-boot.ts";

Deno.test("renderer RSS includes direct children and Linux zygote descendants only for the measured browser", () => {
  const ps = `
  10 1 4096 chrome --yurt-measure=/tmp/target
  11 10 1024 chrome --type=renderer
  14 13 2048 chrome --type=renderer
  13 12 512 chrome --type=zygote
  12 10 512 chrome --type=zygote
  15 12 4096 chrome --type=gpu-process
  20 1 4096 chrome --yurt-measure=/tmp/other
  21 20 512 chrome --type=zygote
  22 21 8192 chrome --type=renderer
  23 20 1024 chrome --type=renderer`;
  assertEquals(rendererMiBFromPs("/tmp/target", ps), 3);
  assertEquals(rendererMiBFromPs("/tmp/other", ps), 9);
  assertEquals(rendererMiBFromPs("/tmp/absent", ps), 0);
});
