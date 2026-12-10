// Fail with one clear sentence when the box is not the one the pins and the results describe.
//   bun benchmarks/release/check-pins.ts
import { assertBox } from "./lib.ts";
import { PINS } from "./versions.ts";

assertBox();
console.log(`pins ok: bun ${PINS.bun}, workerd ${PINS.workerd} (compat ${PINS.workerdCompatDate}), go ${PINS.go}, x86-64 Linux, systemd user manager`);
