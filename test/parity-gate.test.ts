import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkExpected, compareParity, loadApps, NO_ANSWER, normaliseClocks, parseExceptions, ParityInputError, type AppInput, type Exceptions } from "./parity-gate.ts";

const none = (): Exceptions => ({ clockKeys: [], unsupported: {}, cases: {} });
const entry = { reason: "a known limit", issue: "issue-106" };
const app = (over: Partial<AppInput> = {}): AppInput => ({ name: "kv", sproutd: { a: "string:1", b: "string:2" }, standalone: { a: "string:1", b: "string:2" }, ...over });

describe("compareParity", () => {
  test("equal answers pass", () => {
    const r = compareParity([app()], none());
    expect(r.failures).toEqual([]);
    expect(r.totals).toMatchObject({ apps: 1, cases: 2, equal: 2, excepted: 0, different: 0 });
  });

  test("an unlisted difference fails and names the app and case", () => {
    const r = compareParity([app({ sproutd: { a: "string:1", b: "string:9" } })], none());
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0]).toContain("kv: case b differs");
    expect(r.failures[0]).toContain("string:9");
    expect(r.totals.different).toBe(1);
  });

  test("a listed difference passes and counts as excepted", () => {
    const ex = { ...none(), cases: { kv: { b: entry } } };
    const r = compareParity([app({ sproutd: { a: "string:1", b: "string:9" } })], ex);
    expect(r.failures).toEqual([]);
    expect(r.totals).toMatchObject({ equal: 1, excepted: 1, different: 0 });
  });

  test("a case one runtime does not answer fails, even if it is listed", () => {
    const ex = { ...none(), cases: { kv: { b: entry } } };
    const r = compareParity([app({ standalone: { a: "string:1" } })], ex);
    expect(r.failures.join("\n")).toContain("case b: answered by sproutd only");
  });

  test("a stale exception fails: listed, but the answers are equal", () => {
    const ex = { ...none(), cases: { kv: { b: entry } } };
    const r = compareParity([app()], ex);
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0]).toContain("stale exception: case b");
    expect(r.failures[0]).toContain("issue-106");
  });

  test("an exception for a case or an app that does not exist is stale", () => {
    const ex = { ...none(), cases: { kv: { zzz: entry }, nothere: { a: entry } } };
    const r = compareParity([app()], ex);
    expect(r.failures.join("\n")).toContain("kv: stale exception: zzz is not a case");
    expect(r.failures.join("\n")).toContain("cases.nothere names an app that was not run");
  });

  test("two runtimes that both fail to answer a case are a difference, not parity", () => {
    const r = compareParity([app({ sproutd: { a: `${NO_ANSWER} (killed)`, b: "string:2" }, standalone: { a: `${NO_ANSWER} (timeout)`, b: "string:2" } })], none());
    expect(r.failures.join("\n")).toContain("case a differs (neither runtime answered)");
    const same = compareParity([app({ sproutd: { a: NO_ANSWER, b: "string:2" }, standalone: { a: NO_ANSWER, b: "string:2" } })], none());
    expect(same.failures).toHaveLength(1);
  });

  test("a sproutd crash against a real standalone answer needs its exception, and passes with it", () => {
    const sproutd = { a: "string:1", b: `${NO_ANSWER}: the worker ended` };
    expect(compareParity([app({ sproutd })], none()).failures).toHaveLength(1);
    expect(compareParity([app({ sproutd })], { ...none(), cases: { kv: { b: entry } } }).failures).toEqual([]);
  });

  test("an app that answers nothing fails", () => {
    expect(compareParity([app({ sproutd: {}, standalone: {} })], none()).failures.join("\n")).toContain("neither runtime answered a case");
  });

  test("an app that did not answer on a runtime fails unless it is marked unsupported", () => {
    const missing = app({ sproutd: undefined, build: { sproutd: "abi_rejected: Porffor.c" } });
    const r = compareParity([missing], none());
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0]).toContain("no answers from sproutd: abi_rejected");
    const marked = compareParity([missing], { ...none(), unsupported: { kv: { sproutd: entry } } });
    expect(marked.failures).toEqual([]);
    expect(marked.totals).toMatchObject({ apps: 1, cases: 0, uncompared: 2, unsupported: 1 });
    expect(marked.rows[0].note).toContain("sproutd unsupported (issue-106)");
  });

  test("an unsupported marker goes stale when the runtime answers", () => {
    const r = compareParity([app()], { ...none(), unsupported: { kv: { sproutd: entry } } });
    expect(r.failures.join("\n")).toContain("stale exception: sproutd is marked unsupported");
  });

  test("a whole-app failure is not an answer", () => {
    const r = compareParity([app({ sproutd: { __whole: "the host did not start" } })], none());
    expect(r.failures.join("\n")).toContain("no answers from sproutd: the host did not start");
  });

  test("clock values normalise; anything else about the answer still fails", () => {
    const ex = { ...none(), clockKeys: ["oldestMessageTimestamp"] };
    const q = (t: number, backlog = 1) => `object:{"metadata":{"metrics":{"backlogCount":${backlog},"oldestMessageTimestamp":${t}}}}`;
    const same = compareParity([app({ sproutd: { s: q(1794508757034) }, standalone: { s: q(1794508072106) } })], ex);
    expect(same.failures).toEqual([]);
    expect(same.totals).toMatchObject({ equal: 1, clock: 1 });
    const other = compareParity([app({ sproutd: { s: q(1794508757034, 1) }, standalone: { s: q(1794508072106, 2) } })], ex);
    expect(other.failures).toHaveLength(1);
    // a clock in a key that is not listed is a difference
    const unlisted = compareParity([app({ sproutd: { s: q(1794508757034) }, standalone: { s: q(1794508072106) } })], none());
    expect(unlisted.failures).toHaveLength(1);
  });
});

describe("normaliseClocks", () => {
  test("replaces only the listed keys' epoch milliseconds", () => {
    expect(normaliseClocks('{"at":1794508757034,"other":1794508757034}', ["at"])).toBe('{"at":"<clock>","other":1794508757034}');
    expect(normaliseClocks('{"at":42}', ["at"])).toBe('{"at":42}');
    expect(normaliseClocks('{"at":1794508757034}', [])).toBe('{"at":1794508757034}');
  });
});

describe("parseExceptions", () => {
  const bad = (raw: unknown, msg: string) => { try { parseExceptions(raw); throw new Error("did not throw"); } catch (e) { expect(e).toBeInstanceOf(ParityInputError); expect((e as Error).message).toContain(msg); } };
  test("accepts the file's shape", () => {
    expect(parseExceptions({ about: "x", clockKeys: ["t"], unsupported: { events: { sproutd: entry } }, cases: { r2: { multipart: entry } } }).cases.r2.multipart.issue).toBe("issue-106");
    expect(parseExceptions({})).toEqual(none());
  });
  test("malformed files fail with the entry named", () => {
    bad([], "expected a JSON object");
    bad({ cases: { r2: { multipart: { reason: "x" } } } }, 'exceptions.cases.r2.multipart: "issue" must name the issue');
    bad({ cases: { r2: { multipart: { reason: "x", issue: "106" } } } }, '"issue" must name the issue');
    bad({ cases: { r2: { multipart: { reason: " ", issue: "issue-106" } } } }, '"reason" must say why');
    bad({ cases: { r2: { multipart: "known" } } }, "exceptions.cases.r2.multipart: expected");
    bad({ cases: { r2: { multipart: { ...entry, extra: 1 } } } }, 'unknown field "extra"');
    bad({ unsupported: { events: { wasm: entry } } }, 'unknown runtime "wasm"');
    bad({ unsupported: { events: {} } }, "exceptions.unsupported.events");
    bad({ clockKeys: ["a|b"] }, "clockKeys");
    bad({ extra: 1 }, 'unknown top-level field "extra"');
  });
});

describe("checkExpected", () => {
  const totals = { apps: 21, cases: 300, equal: 299, clock: 3, excepted: 1, different: 0, uncompared: 10, unsupported: 1 };
  test("matches or names every moved field", () => {
    expect(checkExpected({ ...totals }, totals)).toEqual([]);
    expect(checkExpected({ ...totals, excepted: 0 }, totals)).toEqual(["totals: excepted is 1, expected 0"]);
    expect(checkExpected(undefined, totals)).toEqual(["expected totals: no `parity` object"]);
  });
});

describe("loadApps", () => {
  test("reads answer files and build.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-gate-"));
    try {
      writeFileSync(join(dir, "kv.sproutd.json"), JSON.stringify({ a: "string:1" }));
      writeFileSync(join(dir, "kv.standalone.json"), JSON.stringify({ a: "string:1" }));
      writeFileSync(join(dir, "events.standalone.json"), JSON.stringify({ a: "string:1" }));
      writeFileSync(join(dir, "build.json"), JSON.stringify({ apps: { kv: { sproutd: "ok", standalone: "ok" }, events: { sproutd: "abi_rejected", standalone: "ok" }, ghost: { sproutd: "build_failed", standalone: "build_failed" } } }));
      const apps = loadApps(dir).sort((a, b) => a.name.localeCompare(b.name));
      expect(apps.map((a) => a.name)).toEqual(["events", "ghost", "kv"]);
      expect(apps[0].build?.sproutd).toBe("abi_rejected");
      const r = compareParity(apps, { ...none(), unsupported: { events: { sproutd: entry } } });
      expect(r.failures.join("\n")).toContain("ghost: no answers from sproutd: build_failed");
      expect(r.failures.join("\n")).toContain("ghost: no answers from standalone");
      expect(r.failures).toHaveLength(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("a malformed answer file is an input error", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-gate-"));
    try {
      writeFileSync(join(dir, "kv.sproutd.json"), JSON.stringify({ a: 1 }));
      expect(() => loadApps(dir)).toThrow(ParityInputError);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
