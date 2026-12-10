// The single-box node: one RivetKit process hosting `bench`, joined to the engine as a pool node.
//
//   RIVET_ENDPOINT=http://127.0.0.1:6420 RIVET_TOKEN=... RIVET_NAMESPACE=default RIVET_POOL=... \
//     bun rivet/node.ts
//
// In the release harness the stack declares this file in the pool unit (systemd, CPUAffinity=2) and the client
// talks to the actors through the engine's gateway on the same box. The actor bodies are `bench-app.ts`; this file
// only starts its registry, once. `bench-app.ts` does not start it on import: an earlier version did, and a node
// that also called `setup()` itself registered the actor type twice and showed up as two nodes in the pool.
import { registry } from "./bench-app.ts";

registry.start();
console.log("rivet node started: actor type 'bench'");
