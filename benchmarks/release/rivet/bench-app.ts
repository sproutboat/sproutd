// The RivetKit actor the Rivet row would use: one actor type, one actor instance (key) per app, the same 18 handler bodies as
// sproutd and workerd. `?w=<workload>&x=11` picks the body, so density can use `w=hello` for every key.
//
// Harness-only detail: the bodies are compiled with `new Function` when the node starts, because this file runs inside Rivet's
// node (Node/Bun), not under sproutd's AOT compiler. The handler source is the same; the compilation moment is not.
import { actor, setup } from "rivetkit";
import { W } from "../specs.ts";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const compiled = Object.fromEntries(Object.entries(W).map(([name, body]) => [name, new AsyncFunction("x", body) as (x: number) => Promise<Response>]));

export const bench = actor({
  onRequest: async (_c, request) => {
    const url = new URL(request.url);
    const name = url.searchParams.get("w") ?? "hello";
    const x = Number(url.searchParams.get("x") ?? 11);
    const fn = compiled[name];
    if (!fn) return new Response(`unknown workload ${name}`, { status: 404 });
    const response: Response = await fn(x);
    return new Response(await response.text());
  },
  actions: {},
});

export const registry = setup({ use: { bench } });
