# Test corpus: notices

`sproutd` is licensed under Apache-2.0 (see the root `LICENSE`). This file and
[THIRD-PARTY.md](THIRD-PARTY.md) cover only the test corpora under
`test/corpus/`. The components that ship in the binaries are in the root
`NOTICE` and `THIRD-PARTY.md`.

The rule for a corpus is simple: code that comes from someone else is either
fetched at a pinned commit into a cache (never committed) or, if it is
vendored, it is listed here with its licence and attribution.

## Fetched at a pinned commit (not vendored)

### Cloudflare Workers examples

- Source: <https://github.com/cloudflare/cloudflare-docs>, `src/content/docs/workers/examples`
- Pin: commit `d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd` (2026-10-19)
- Licence: **CC-BY-4.0** (the repository's `LICENSE` is Creative Commons
  Attribution 4.0 International)
- Copyright: Cloudflare, Inc. and the Cloudflare documentation contributors
- How it is used: `test/fetch-examples.ts` sparse-checkouts the pinned commit
  into `SPROUTD_EXAMPLES_CACHE` (default `../cloudflare-docs` next to the output
  directory) and extracts the 48 Worker handlers. Nothing from this corpus is
  stored in the repository.
- Modifications: the handlers are extracted from documentation pages into `.js`
  or `.ts` files and compiled by the test harness. That extraction is a
  modification for copyright purposes; the tests are the only use.
- Attribution: "Worker examples from the Cloudflare Workers documentation,
  © Cloudflare, Inc., licensed CC BY 4.0, extracted at commit `d723a5f4`.
  Modified for testing. Cloudflare does not endorse or sponsor sproutd."

### Second corpus: templates and Hono apps

- Source and pins:
  - <https://github.com/cloudflare/templates> at `9674298a122ac464f8d4d8d2b38c3491d6b35d18`
  - <https://github.com/honojs/starter> at `c59d199151b2f54d03dc2c2ccd9dd18654e9e7a2`
  - <https://github.com/honojs/examples> at `3b0b62875a0e1265763fea1c6388866d5697ef81`
- Licences: **MIT** for all three at those commits (`cloudflare/templates`
  `LICENSE`; the Hono repositories declare `"license": "MIT"` in their root
  `package.json`).
- Copyright: Cloudflare, Inc. for `cloudflare/templates`; Yusuke Wada and the
  Hono contributors for the Hono repositories.
- How it is used: the compatibility harness in
  the compatibility harness fetches each repository at its pin into a work
  directory and builds it as shipped. It is
  never committed and never runs from this tree.
- Modifications: none to the fetched trees. The harness adds only the `main`
  entry for examples that pass it on the command line, and its own wrangler
  config where the example expects one.

## Vendored

### `test/corpus/realapps/`

Generated `.generated.js` application modules produced by the Sproutboat
toolchain from first-party sources. They are first-party code under
Apache-2.0, with two embedded third-party components whose notices travel
with the generated output: the web-streams-polyfill (MIT, © Mattias Buelens
and © Diwank Singh Tomer) and the Porffor runtime (MIT, © Oliver Medhurst).
The root `NOTICE` carries those copyright lines and permission notices.

### `test/corpus/probes/node-ffi.generated.js`

First-party generated probe under Apache-2.0.

### `test/corpus/a5-probes/`

First-party hand-written Worker probes under Apache-2.0.

### `test/corpus/*.json` (`analysis-probes`, `globals-probes`, `b10-specs`, `b10-real-specs`, `density-workloads`)

First-party test specifications under Apache-2.0. The `b10` and density bodies
are generated JavaScript written for this repository; they embed no third-party
code.

## Not part of the published tree

No copy of the Cloudflare examples is kept in this repository: the pre-publish check fails if a copied corpus appears under
`test/corpus/` or in a `benchmarks/release/` harness.
