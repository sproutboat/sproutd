// Which sandbox provider a build compiles in. The closed provider (src/sandbox-hardened.h, the hardened
// isolation a Cloud host runs) is not in the open tree, and choosing it by the header's presence alone meant
// a tree that lost the file built an open host and still passed the digest check. SPROUTD_PROVIDER names the
// provider explicitly: `hardened` fails when the header is absent instead of falling back to open, and `open`
// builds the open provider even in a tree that has the header. Unset keeps the old detection (the header's
// presence), so an existing tree builds as it did.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Provider = "hardened" | "open";
export const CLOSED_HEADER = "sandbox-hardened.h";

/** The provider this build chose: SPROUTD_PROVIDER when set (and the header present for `hardened`), else the tree's. */
export function chooseProvider(repoRoot: string, where: string): Provider {
  const asked = (process.env.SPROUTD_PROVIDER ?? "").trim();
  if (asked !== "" && asked !== "hardened" && asked !== "open")
    throw new Error(`${where}: SPROUTD_PROVIDER must be "hardened" or "open", not "${asked}"`);
  if (asked === "hardened" && !existsSync(join(repoRoot, "src", CLOSED_HEADER)))
    throw new Error(
      `${where}: SPROUTD_PROVIDER=hardened but src/${CLOSED_HEADER} is not in this tree. The hardened provider is missing: copy it in, or build the open tree without the switch.`,
    );
  if (asked === "hardened" || asked === "open") return asked;
  return existsSync(join(repoRoot, "src", CLOSED_HEADER)) ? "hardened" : "open";
}

/** The -D that compiles the closed provider in, named through the seam in src/native-host.cpp; none for open. */
export function providerFlags(provider: Provider): string[] {
  return provider === "hardened" ? [`-DSPROUTD_PROVIDER_HEADER="${CLOSED_HEADER}"`] : [];
}

/**
 * The provider a built generation records: its generation `manifest.json` (`provider`, written by
 * build/a21/build-native-host.ts) and the native host's own `native-host/manifest.json` carry the same
 * answer. null when an older generation has neither. The Cloud's bundle step reads the first.
 */
export function recordedProvider(generationDir: string): Provider | null {
  for (const file of [join(generationDir, "manifest.json"), join(generationDir, "native-host", "manifest.json")]) {
    if (!existsSync(file)) continue;
    const provider = (JSON.parse(readFileSync(file, "utf8")) as { provider?: unknown }).provider;
    if (provider === "hardened" || provider === "open") return provider;
  }
  return null;
}
