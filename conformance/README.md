# API conformance (W2, gate 2)

One Workers app per API, 15 APIs and 227 cases. Each app answers `GET /` with a JSON
object (one tagged string per case) and `GET /?case=NAME` with that case alone. Cases are
offline and deterministic, so workerd running the same file is the reference: a case
passes when sproutd's string is equal. A throw records only the error's name, since
messages differ between engines.

```
bun conformance/gen.ts                           # after editing cases
bun test/a5-build.ts conformance GENERATION out/conf --cli ../sproutboat-cli/src/main.ts
# on a Linux host:
bun test/conformance-diff.ts out/conf RUNTIME_DIR WORKERD result.json
```

`RUNTIME_DIR` holds `native-host`, `module-a.so` and `libsprout-native.so` of the
generation the modules were compiled for. Past scores are in
the archived bench data.

## Both runtimes, automatically (plan 004)

A case added here (to `gen.ts`, or to `bindings/*.js`) runs on the standalone executable and on sproutd at the next requalification of the `prelude` and `porffor` tiers, with nothing else to wire: the qualification run builds every app both ways, asks both, and `test/parity-gate.ts` fails the run when they answer a case differently. A difference that is known goes in `test/parity-exceptions.json` with its issue (see the archived Porffor upgrade notes, "The runtime parity gate"). A binding with a host-specific path (R2 transfer tickets were one) gets a case here, not a smoke: the case then runs on both.
