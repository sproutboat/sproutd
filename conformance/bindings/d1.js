// D1 binding conformance (gate 3): one Workers app, run against miniflare/workerd for the
// reference (test/bindings/reference.ts) and against sproutd (test/bindings-smoke.ts).
// GET / runs every case in order on a database it resets first; GET /?case=NAME runs one
// (after the reset). A result is a tagged string as in conformance/gen.ts, except that a
// throw records its name and message: D1's error text is part of what apps see.
// Times are dropped (duration, timings) and `meta` is compared by its keys plus the
// fields an app reads (changes, last_row_id, changed_db, rows_read, rows_written).
// GET /persist, POST /persist?v=X, POST /begin, /fill and /empty are outside the cases: the smoke uses
// them to check that data survives reaping and that an abandoned transaction blocks nothing.
const show = (v) => {
  if (v instanceof ArrayBuffer) v = new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return Object.prototype.toString.call(v) + ":" + Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).join(",");
  if (typeof v === "object" && v !== null) {
    let json; try { json = JSON.stringify(v); } catch { json = "unserializable"; }
    return Object.prototype.toString.call(v) + ":" + json;
  }
  return typeof v + ":" + String(v);
};
const META = ["changes", "last_row_id", "changed_db", "rows_read", "rows_written"];
const meta = (m) => {
  const out = { keys: Object.keys(m || {}).filter((k) => k !== "duration" && k !== "timings").sort() };
  for (const k of META) out[k] = m ? m[k] : undefined;
  return out;
};
const result = (r) => ({ keys: Object.keys(r).sort(), success: r.success, results: r.results, meta: meta(r.meta) });
const types = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? "null" : Array.isArray(v) ? "array" : typeof v]));

let DB;
const reset = async () => {
  await DB.prepare("DROP TABLE IF EXISTS t").run();
  await DB.prepare("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, n REAL, b BLOB)").run();
};
const seed = async () => {
  await DB.batch([
    DB.prepare("INSERT INTO t (id, name, n) VALUES (?1, ?2, ?3)").bind(1, "one", 1.5),
    DB.prepare("INSERT INTO t (id, name, n) VALUES (?1, ?2, ?3)").bind(2, "two", 2),
  ]);
};
const count = async () => (await DB.prepare("SELECT count(*) AS c FROM t").first("c"));

const CASES = {
  // Statements and results
  runInsert: async () => result(await DB.prepare("INSERT INTO t (name, n) VALUES (?, ?)").bind("a", 1.5).run()),
  allSelect: async () => { await seed(); return result(await DB.prepare("SELECT id, name, n FROM t ORDER BY id").all()); },
  allEmpty: async () => result(await DB.prepare("SELECT * FROM t").all()),
  runSelect: async () => { await seed(); return result(await DB.prepare("SELECT name FROM t ORDER BY id").run()); },
  runUpdate: async () => { await seed(); return result(await DB.prepare("UPDATE t SET n = n + 1").run()); },
  runDelete: async () => { await seed(); return result(await DB.prepare("DELETE FROM t WHERE id = ?").bind(2).run()); },
  lastRowId: async () => { await seed(); const r = await DB.prepare("INSERT INTO t (name) VALUES ('x')").run(); return [r.meta.last_row_id, r.meta.changes]; },
  firstRow: async () => { await seed(); return DB.prepare("SELECT id, name FROM t ORDER BY id").first(); },
  firstColumn: async () => { await seed(); return DB.prepare("SELECT id, name FROM t ORDER BY id").first("name"); },
  firstNoRows: async () => DB.prepare("SELECT * FROM t").first(),
  firstNoRowsColumn: async () => DB.prepare("SELECT * FROM t").first("name"),
  firstMissingColumn: async () => { await seed(); return DB.prepare("SELECT id FROM t").first("nope"); },
  raw: async () => { await seed(); return DB.prepare("SELECT id, name FROM t ORDER BY id").raw(); },
  rawColumnNames: async () => { await seed(); return DB.prepare("SELECT id, name FROM t ORDER BY id").raw({ columnNames: true }); },
  rawEmpty: async () => DB.prepare("SELECT id FROM t").raw(),
  rawEmptyColumnNames: async () => DB.prepare("SELECT id FROM t").raw({ columnNames: true }),
  duplicateColumns: async () => (await DB.prepare("SELECT 1 AS a, 2 AS a").all()).results,
  duplicateColumnsRaw: async () => DB.prepare("SELECT 1 AS a, 2 AS a").raw({ columnNames: true }),
  expressionColumn: async () => DB.prepare("SELECT 1 + 1, upper('x')").first(),
  // Binding
  bindTypes: async () => { const row = await DB.prepare("SELECT ?1 AS a, ?2 AS b, ?3 AS c, ?4 AS d, ?5 AS e, ?6 AS f").bind(null, 1, 1.5, "s", true, false).first(); return [row, types(row)]; },
  bindPositional: async () => DB.prepare("SELECT ? AS a, ? AS b").bind(1, 2).first(),
  bindNumberedReuse: async () => DB.prepare("SELECT ?1 AS a, ?1 AS b, ?2 AS c").bind("x", "y").first(),
  bindUndefined: async () => DB.prepare("SELECT ?1 AS a").bind(undefined).first(),
  bindObject: async () => DB.prepare("SELECT ?1 AS a").bind({ a: 1 }).first(),
  bindBigInt: async () => DB.prepare("SELECT ?1 AS a").bind(10n).first(),
  bindTooFew: async () => DB.prepare("SELECT ?1 AS a, ?2 AS b").bind(1).first(),
  bindTooMany: async () => DB.prepare("SELECT ?1 AS a").bind(1, 2).first(),
  bindNone: async () => DB.prepare("SELECT ?1 AS a").first(),
  bindTwice: async () => DB.prepare("SELECT ?1 AS a").bind(1).bind(2).first(),
  bindBlob: async () => { await DB.prepare("INSERT INTO t (id, b) VALUES (1, ?)").bind(new Uint8Array([0, 1, 255])).run(); const v = await DB.prepare("SELECT b FROM t").first("b"); return [Array.isArray(v) ? "array" : Object.prototype.toString.call(v), v]; },
  bindArrayBuffer: async () => { await DB.prepare("INSERT INTO t (id, b) VALUES (1, ?)").bind(new Uint8Array([7, 8]).buffer).run(); return DB.prepare("SELECT hex(b) AS h, typeof(b) AS t FROM t").first(); },
  blobLiteral: async () => { const v = await DB.prepare("SELECT x'00ff' AS b").first("b"); return [Array.isArray(v) ? "array" : Object.prototype.toString.call(v), v]; },
  bindStoredTypes: async () => DB.prepare("SELECT typeof(?1) AS a, typeof(?2) AS b, typeof(?3) AS c, typeof(?4) AS d").bind(1, 1.5, "1", true).first(),
  // Values
  integers: async () => DB.prepare("SELECT 1 AS a, -1 AS b, 1.0 AS c, '1' AS d, 0.1 + 0.2 AS e").first(),
  bigInteger: async () => DB.prepare("SELECT 9007199254740993 AS a, -9223372036854775808 AS b").first(),
  nullValue: async () => { const row = await DB.prepare("SELECT NULL AS a").first(); return [row, types(row)]; },
  unicode: async () => { await DB.prepare("INSERT INTO t (id, name) VALUES (1, ?)").bind("é\u{1F600}\u0000z").run(); return DB.prepare("SELECT name, length(name) AS l FROM t").first(); },
  emptyString: async () => DB.prepare("SELECT '' AS a, length('') AS l").first(),
  // Errors
  syntaxError: async () => DB.prepare("SELEC 1").all(),
  missingTable: async () => DB.prepare("SELECT * FROM nope").all(),
  uniqueViolation: async () => { await seed(); return DB.prepare("INSERT INTO t (id) VALUES (1)").run(); },
  notNullViolation: async () => { await DB.exec("DROP TABLE IF EXISTS nn; CREATE TABLE nn (a TEXT NOT NULL)"); return DB.prepare("INSERT INTO nn (a) VALUES (NULL)").run(); },
  emptyStatement: async () => DB.prepare("").all(),
  beginTransaction: async () => DB.prepare("BEGIN TRANSACTION").run(),
  // Batch
  batch: async () => { const rs = await DB.batch([DB.prepare("INSERT INTO t (id, name) VALUES (1, 'a')"), DB.prepare("INSERT INTO t (id, name) VALUES (2, 'b')"), DB.prepare("SELECT id, name FROM t ORDER BY id")]); return rs.map(result); },
  batchBound: async () => { const s = DB.prepare("INSERT INTO t (id, name) VALUES (?, ?)"); const rs = await DB.batch([s.bind(1, "a"), s.bind(2, "b")]); return [rs.length, await count()]; },
  batchRollback: async () => { let error; try { await DB.batch([DB.prepare("INSERT INTO t (id) VALUES (5)"), DB.prepare("INSERT INTO t (id) VALUES (5)")]); } catch (e) { error = e.name + ": " + e.message; } return [error, await count()]; },
  batchEmpty: async () => DB.batch([]),
  // exec
  exec: async () => { const r = await DB.exec("INSERT INTO t (id) VALUES (1); INSERT INTO t (id) VALUES (2)"); return [Object.keys(r).sort(), r.count, typeof r.duration, await count()]; },
  execNewlines: async () => { const r = await DB.exec("INSERT INTO t (id) VALUES (1);\nINSERT INTO t (id) VALUES (2);\n"); return [r.count, await count()]; },
  execError: async () => DB.exec("INSERT INTO t (id) VALUES (1); SELEC 2"),
  execPartial: async () => { try { await DB.exec("INSERT INTO t (id) VALUES (1);\nSELEC 2"); } catch (e) { return ["threw", e.message, await count()]; } return ["ok", await count()]; },
  execSelect: async () => { const r = await DB.exec("SELECT 1"); return r.count; },
  // Shapes
  statementIsThenable: async () => [typeof DB.prepare("SELECT 1").all().then, typeof DB.prepare("SELECT 1").first().then, typeof DB.prepare("SELECT 1").run().then, typeof DB.prepare("SELECT 1").raw().then, typeof DB.batch([DB.prepare("SELECT 1")]).then, typeof DB.exec("SELECT 1").then],
  thenChain: async () => DB.prepare("SELECT 41 AS a").first("a").then((a) => a + 1),
  promiseAll: async () => (await Promise.all([DB.prepare("SELECT 1 AS a").first("a"), DB.prepare("SELECT 2 AS a").first("a")])),
  methods: async () => [typeof DB.prepare, typeof DB.batch, typeof DB.exec, typeof DB.dump, typeof DB.withSession, typeof DB.prepare("SELECT 1").bind],
  prepareReuse: async () => { const s = DB.prepare("SELECT ?1 AS a"); return [await s.bind(1).first("a"), await s.bind(2).first("a")]; },
  // Pragmas and schema
  pragmaTableInfo: async () => (await DB.prepare("PRAGMA table_info(t)").all()).results.map((c) => [c.name, c.type, c.pk]),
  pragmaUserVersion: async () => DB.prepare("PRAGMA user_version").first(),
  sqliteMaster: async () => (await DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 't'").all()).results,
  returning: async () => (await DB.prepare("INSERT INTO t (id, name) VALUES (9, 'r') RETURNING id, name").all()).results,
  jsonFunctions: async () => DB.prepare("SELECT json_extract('{\"a\":[1,2]}', '$.a[1]') AS v, json_array(1, 'x') AS j").first(),
  foreignKeys: async () => DB.prepare("PRAGMA foreign_keys").first(),
  // Errors, more (2026-10-29 probe of D1's wording)
  missingColumn: async () => DB.prepare("SELECT zz FROM t").all(),
  tableExists: async () => DB.prepare("CREATE TABLE t (x)").run(),
  datatypeMismatch: async () => DB.prepare("INSERT INTO t (id) VALUES ('abc')").run(),
  columnCountMismatch: async () => DB.prepare("INSERT INTO t VALUES (1)").run(),
  foreignKeyViolation: async () => { await DB.exec("DROP TABLE IF EXISTS fk; CREATE TABLE fk (a REFERENCES t(id))"); return DB.prepare("INSERT INTO fk VALUES (999)").run(); },
  dropMissingIndex: async () => DB.prepare("DROP INDEX nope").run(),
  incompleteInput: async () => DB.prepare("CREATE TABLE bad (").run(),
  bareSemicolon: async () => DB.prepare(";").all(),
  commentOnly: async () => DB.prepare("-- hi").all(),
  multiStatementPrepare: async () => { const r = await DB.prepare("INSERT INTO t (id) VALUES (7); INSERT INTO t (id) VALUES (8)").run(); return [r.meta.changes, await count()]; },
  multiStatementGarbage: async () => DB.prepare("SELECT 1 AS a; garbage").run(),
  bindNamedStyles: async () => [await DB.prepare("SELECT @a AS v").bind("1").first(), await DB.prepare("SELECT ?3 AS v").bind("a", "b", "c").first(), await DB.prepare("SELECT ?2 AS v").bind("a", "b").first()],
  batchSyntaxError: async () => DB.batch([DB.prepare("SELECT 1"), DB.prepare("SELEC 2")]),
  batchBindMismatch: async () => DB.batch([DB.prepare("SELECT ?").bind(1), DB.prepare("SELECT ?")]),
  batchTransaction: async () => DB.batch([DB.prepare("SELECT 1"), DB.prepare("BEGIN")]),
  batchUniqueRollbackText: async () => { await seed(); return DB.batch([DB.prepare("INSERT INTO t (id) VALUES (3)"), DB.prepare("INSERT INTO t (id) VALUES (3)")]); },
  execEmpty: async () => DB.exec(""),
  execSemicolon: async () => DB.exec(";"),
  execMissingTable: async () => DB.exec("SELECT * FROM nope"),
  execSecondOnLine: async () => DB.exec("SELECT 1; SELEC 2"),
  execIncomplete: async () => DB.exec("SELECT 1,"),
  // Pragmas: D1 allows a list of them (names as written), everything else is "not authorized"
  pragmaIntegrityCheck: async () => DB.prepare("PRAGMA integrity_check").first(),
  pragmaPageCount: async () => DB.prepare("PRAGMA page_count").all(),
  pragmaJournalMode: async () => DB.prepare("PRAGMA journal_mode").first(),
  pragmaSetUserVersion: async () => DB.prepare("PRAGMA user_version = 5").run(),
  pragmaUpperCase: async () => DB.prepare("PRAGMA TABLE_INFO(t)").all(),
  pragmaMainSchema: async () => (await DB.prepare("PRAGMA main.table_info(t)").all()).results.length,
  pragmaTempSchema: async () => DB.prepare("PRAGMA temp.table_info(t)").all(),
  pragmaUnknown: async () => DB.prepare("PRAGMA nonexistent_thing").all(),
  pragmaAfterComment: async () => DB.prepare("-- c\nPRAGMA user_version").all(),
  pragmaTableXinfo: async () => (await DB.prepare("PRAGMA table_xinfo(t)").all()).results.map((c) => [c.name, c.hidden]),
  pragmaIndexList: async () => { await DB.exec("CREATE INDEX ix_name ON t (name)"); return (await DB.prepare("PRAGMA index_list(t)").all()).results.map((r) => [r.name, r.unique, r.origin]); },
  pragmaIndexInfo: async () => { await DB.exec("CREATE INDEX ix_name ON t (name)"); return (await DB.prepare("PRAGMA index_info(ix_name)").all()).results; },
  pragmaForeignKeyList: async () => { await DB.exec("DROP TABLE IF EXISTS fk; CREATE TABLE fk (a REFERENCES t(id))"); return (await DB.prepare("PRAGMA foreign_key_list(fk)").all()).results.map((r) => [r.table, r.from, r.to]); },
  pragmaForeignKeysSet: async () => { await DB.prepare("PRAGMA foreign_keys = OFF").run(); return [(await DB.prepare("PRAGMA foreign_keys").first("foreign_keys"))]; },
  pragmaDeferForeignKeys: async () => DB.prepare("PRAGMA defer_foreign_keys").first(),
  pragmaQuickCheck: async () => DB.prepare("PRAGMA quick_check").first(),
  pragmaOptimize: async () => (await DB.prepare("PRAGMA optimize").all()).results,
  pragmaBatchDenied: async () => DB.batch([DB.prepare("SELECT 1"), DB.prepare("PRAGMA user_version")]),
  pragmaExecDenied: async () => DB.exec("PRAGMA user_version"),
  pragmaExecSecond: async () => DB.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 3"),
  // Numbers bind as REAL, multi-statement prepare is all or nothing
  bindRealDivision: async () => DB.prepare("SELECT ? / ? AS d").bind(7, 2).first("d"),
  bindRealIntoText: async () => { await DB.prepare("INSERT INTO t (id, name, n) VALUES (?, ?, ?)").bind(70, 7, 7).run(); return DB.prepare("SELECT id, typeof(id) AS a, name, typeof(name) AS b, n, typeof(n) AS c FROM t WHERE id = ?").bind(70).first(); },
  bindRealKeyLookup: async () => { await seed(); return [(await DB.prepare("SELECT name FROM t WHERE id = ?").bind(2).first("name")), (await DB.prepare("SELECT id FROM t WHERE id IN (?, ?) ORDER BY id LIMIT ? OFFSET ?").bind(1, 2, 5, 1).all()).results]; },
  bindRealLastRowId: async () => { const r = await DB.prepare("INSERT INTO t (id, name) VALUES (?, ?)").bind(41, "k").run(); return [r.meta.last_row_id, r.meta.changes]; },
  multiStatementRollback: async () => { await DB.exec("DROP TABLE IF EXISTS mr; CREATE TABLE mr (v TEXT UNIQUE)"); let error; try { await DB.prepare("INSERT INTO mr VALUES ('a'); INSERT INTO mr VALUES ('a')").run(); } catch (e) { error = e.message; } return [error, (await DB.prepare("SELECT count(*) AS c FROM mr").first("c"))]; },
  multiStatementGarbageRollback: async () => { let error; try { await DB.prepare("INSERT INTO t (id) VALUES (80); garbage").run(); } catch (e) { error = e.message; } return [error, await count()]; },
  multiStatementParams: async () => DB.prepare("INSERT INTO t (id) VALUES (?); INSERT INTO t (id) VALUES (?)").bind(1, 2).run(),
  multiStatementLastParam: async () => (await DB.prepare("INSERT INTO t (id) VALUES (90); SELECT id FROM t WHERE id = ?").bind(90).all()).results,
  multiStatementTrailingComment: async () => DB.prepare("INSERT INTO t (id) VALUES (91); -- c").run(),
  multiStatementChanges: async () => { await seed(); const r = await DB.prepare("UPDATE t SET name = 'x'; DELETE FROM t WHERE id = 1").run(); return [r.meta.changes, await count()]; },
  pragmaExecAllowed: async () => (await DB.exec("PRAGMA foreign_keys = ON; PRAGMA table_info(t)")).count,
};

export default {
  async fetch(request, env) {
    DB = env.DB;
    const url = new URL(request.url);
    if (url.pathname === "/fill") {
      // Writes 64 KiB rows until D1 refuses one (the storage quota), at most ?n rows.
      const n = Number(url.searchParams.get("n") || 64);
      let rows = 0, error = null;
      try { await DB.exec("CREATE TABLE IF NOT EXISTS fill (b BLOB)"); } catch (e) { return new Response(JSON.stringify({ rows, error: e.message }), { headers: { "content-type": "application/json" } }); }
      for (; rows < n; rows++) {
        try { await DB.prepare("INSERT INTO fill VALUES (zeroblob(65536))").run(); } catch (e) { error = e.message; break; }
      }
      return new Response(JSON.stringify({ rows, error }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/empty") {
      await DB.exec("CREATE TABLE IF NOT EXISTS fill (b BLOB)");
      await DB.exec("DELETE FROM fill");
      await DB.prepare("VACUUM").run(); // not exec(): from 2026-10-24 it runs in a transaction
      // The WAL file counts toward the quota too; truncate it (not possible under capture).
      await DB.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
      return new Response("emptied");
    }
    if (url.pathname === "/begin") {
      // Leaves a transaction open in this worker (older dates allow BEGIN; 2026-10-24
      // refuses it, as D1 does), with an uncommitted write in it.
      try {
        await DB.exec("CREATE TABLE IF NOT EXISTS persist (k TEXT PRIMARY KEY, v TEXT)");
        await DB.prepare("BEGIN").run();
        await DB.prepare("INSERT INTO persist (k, v) VALUES ('k', 'uncommitted') ON CONFLICT (k) DO UPDATE SET v = 'uncommitted'").run();
        return new Response("open");
      } catch (e) {
        return new Response("refused: " + e.message);
      }
    }
    if (url.pathname === "/persist") {
      // Only a POST creates the table: a GET must not write (it would count as a write for a
      // database frozen by the quota).
      if (request.method === "POST") await DB.exec("CREATE TABLE IF NOT EXISTS persist (k TEXT PRIMARY KEY, v TEXT)");
      if (request.method === "POST") await DB.prepare("INSERT INTO persist (k, v) VALUES ('k', ?1) ON CONFLICT (k) DO UPDATE SET v = ?1").bind(url.searchParams.get("v")).run();
      let v = null;
      try { v = await DB.prepare("SELECT v FROM persist WHERE k = 'k'").first("v"); } catch {}
      const check = await DB.prepare("PRAGMA quick_check").first("quick_check");
      return new Response(JSON.stringify({ v, check }), { headers: { "content-type": "application/json" } });
    }
    const only = url.searchParams.get("case");
    const out = {};
    for (const [name, run] of Object.entries(CASES)) {
      if (only !== null && name !== only) continue;
      try { await reset(); out[name] = show(await run()); } catch (e) { out[name] = "THROWS " + (e && e.name) + ": " + (e && e.message); }
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  },
};
