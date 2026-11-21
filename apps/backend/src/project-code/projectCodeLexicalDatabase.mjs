import { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { contractError } from "./projectCodeContracts.mjs";
import { queryIdentifier, normalizeTokens, expandQueryTokens, resultFromRow, deduplicateResults } from "./projectCodeIndexTokens.mjs";

const MAX_OPEN_QUERY_GENERATIONS = 16;
const queryConnections = new Map();
function assertDatabaseWorker() {
  if (isMainThread) throw contractError("DATABASE_THREAD_BOUNDARY", "Project-code SQLite must run inside a database Worker.", 503);
}

export function querySqliteTextSymbolIndex(index, query, options = {}) {
  assertDatabaseWorker();
  const statements = queryStatements(index.databasePath);
  const needle = queryIdentifier(query);
  const tokens = options.includeText === true ? expandQueryTokens(query) : [];
  const results = [];
  let symbolRows = statements.symbolExact.all(needle);
  if (symbolRows.length === 0) symbolRows = statements.symbolPrefix.all(`${needle}%`);
  for (const row of symbolRows) results.push(resultFromRow(row, row.normalized_name === needle ? 1 : 0.92));
  const wantsCalls = /(?:caller|usage|uses|调用|谁调用)/iu.test(query);
  if (wantsCalls || symbolRows.length === 0) {
    let callRows = statements.callExact.all(needle);
    if (callRows.length === 0) callRows = statements.callPrefix.all(`${needle}%`);
    for (const row of callRows) results.push(resultFromRow(row, wantsCalls ? 0.96 : 0.84));
  }
  if (/(?:import|dependency|depends|引用|依赖)/iu.test(query) || symbolRows.length === 0) {
    let importRows = statements.importExact.all(needle);
    if (importRows.length === 0) importRows = statements.importContains.all(`%${needle}%`);
    for (const row of importRows) results.push(resultFromRow(row, 0.8));
  }
  if (tokens.length > 0) {
    const match = tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
    const rows = statements.fts.all(match);
    for (const row of rows) results.push(resultFromRow(row, Math.max(0.3, Math.min(0.78, 0.76 - Number(row.rank ?? 0) / 100))));
  }
  return deduplicateResults(results).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line).slice(0, options.limit ?? 50);
}

export function closeLexicalConnections() {
  assertDatabaseWorker();
  for (const { database } of queryConnections.values()) database.close();
  queryConnections.clear();
}

function queryStatements(databasePath) {
  const cached = queryConnections.get(databasePath);
  if (cached) {
    queryConnections.delete(databasePath);
    queryConnections.set(databasePath, cached);
    return cached.statements;
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout=1000; PRAGMA query_only=ON; PRAGMA cache_size=-8192; PRAGMA mmap_size=268435456;");
  let statements;
  try {
    statements = Object.freeze({
    symbolExact: database.prepare(`SELECT f.path,s.start_line AS line,s.name AS symbol,s.kind,s.snippet,s.normalized_name
      FROM symbols s JOIN files f ON f.file_id=s.file_id WHERE s.normalized_name=? LIMIT 100`),
    symbolPrefix: database.prepare(`SELECT f.path,s.start_line AS line,s.name AS symbol,s.kind,s.snippet,s.normalized_name
      FROM symbols s JOIN files f ON f.file_id=s.file_id WHERE s.normalized_name LIKE ? LIMIT 100`),
    callExact: database.prepare(`SELECT f.path,c.line,NULL AS symbol,'call' AS kind,c.snippet,c.normalized_callee
      FROM calls c JOIN files f ON f.file_id=c.file_id WHERE c.normalized_callee=? LIMIT 100`),
    callPrefix: database.prepare(`SELECT f.path,c.line,NULL AS symbol,'call' AS kind,c.snippet,c.normalized_callee
      FROM calls c JOIN files f ON f.file_id=c.file_id WHERE c.normalized_callee LIKE ? LIMIT 100`),
    importExact: database.prepare(`SELECT f.path,i.line,NULL AS symbol,'import' AS kind,i.snippet,i.normalized_name
      FROM imports i JOIN files f ON f.file_id=i.file_id WHERE i.normalized_name=? LIMIT 50`),
    importContains: database.prepare(`SELECT f.path,i.line,NULL AS symbol,'import' AS kind,i.snippet,i.normalized_name
      FROM imports i JOIN files f ON f.file_id=i.file_id WHERE i.normalized_name LIKE ? LIMIT 50`),
    fts: database.prepare(`SELECT f.path,l.line,NULL AS symbol,'text' AS kind,l.snippet,lexical_fts.rank AS rank
      FROM lexical_fts JOIN lexical_segments l ON l.segment_id=lexical_fts.rowid
      JOIN files f ON f.file_id=l.file_id
      WHERE lexical_fts MATCH ? AND lexical_fts.rank MATCH 'bm25(5.0,4.0,1.0)'
      ORDER BY lexical_fts.rank LIMIT 100`)
  });
  } catch (error) { database.close(); throw error; }
  queryConnections.set(databasePath, { database, statements });
  while (queryConnections.size > MAX_OPEN_QUERY_GENERATIONS) {
    const oldest = queryConnections.keys().next().value;
    queryConnections.get(oldest).database.close();
    queryConnections.delete(oldest);
  }
  return statements;
}

export function writeLexicalDatabase(path, index) {
  assertDatabaseWorker();
  const database = new DatabaseSync(path);
  try {
    // This database is built in a private staging directory and is not
    // published until integrity_check succeeds, so rollback durability adds
    // latency without protecting an observable generation.
    database.exec(`PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY; PRAGMA locking_mode=EXCLUSIVE;
      CREATE TABLE files(file_id INTEGER PRIMARY KEY,path TEXT NOT NULL UNIQUE,language TEXT NOT NULL,content_hash TEXT NOT NULL,byte_length INTEGER NOT NULL DEFAULT 0,line_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE symbols(symbol_id INTEGER PRIMARY KEY,file_id INTEGER NOT NULL,name TEXT NOT NULL,normalized_name TEXT NOT NULL,qualified_name TEXT,kind TEXT NOT NULL,container_name TEXT,start_line INTEGER NOT NULL,end_line INTEGER,signature TEXT,snippet TEXT NOT NULL);
      CREATE INDEX symbols_exact ON symbols(normalized_name); CREATE INDEX symbols_file ON symbols(file_id,start_line);
      CREATE TABLE calls(call_id INTEGER PRIMARY KEY,file_id INTEGER NOT NULL,callee_name TEXT NOT NULL,normalized_callee TEXT NOT NULL,line INTEGER NOT NULL,snippet TEXT NOT NULL);
      CREATE INDEX calls_callee ON calls(normalized_callee);
      CREATE TABLE imports(file_id INTEGER NOT NULL,imported_name TEXT NOT NULL,normalized_name TEXT NOT NULL,line INTEGER NOT NULL,snippet TEXT NOT NULL);
      CREATE INDEX imports_name ON imports(normalized_name);
      CREATE TABLE lexical_segments(segment_id INTEGER PRIMARY KEY,file_id INTEGER NOT NULL,line INTEGER NOT NULL,snippet TEXT NOT NULL);
      CREATE VIRTUAL TABLE lexical_fts USING fts5(path_tokens,symbol_tokens,text_tokens,tokenize='unicode61');`);
    const fileInsert = database.prepare("INSERT INTO files(path,language,content_hash,line_count) VALUES(?,?,?,?)");
    const symbolInsert = database.prepare("INSERT INTO symbols(file_id,name,normalized_name,qualified_name,kind,container_name,start_line,end_line,signature,snippet) VALUES(?,?,?,?,?,?,?,?,?,?)");
    const callInsert = database.prepare("INSERT INTO calls(file_id,callee_name,normalized_callee,line,snippet) VALUES(?,?,?,?,?)");
    const importInsert = database.prepare("INSERT INTO imports(file_id,imported_name,normalized_name,line,snippet) VALUES(?,?,?,?,?)");
    const segmentInsert = database.prepare("INSERT INTO lexical_segments(file_id,line,snippet) VALUES(?,?,?)");
    const ftsInsert = database.prepare("INSERT INTO lexical_fts(rowid,path_tokens,symbol_tokens,text_tokens) VALUES(?,?,?,?)");
    database.exec("BEGIN IMMEDIATE");
    for (const document of index.documents) {
      const fileId = Number(fileInsert.run(
        document.path, document.language, document.contentHash, document.segments.at(-1)?.line ?? 0
      ).lastInsertRowid);
      for (const symbol of document.symbols) symbolInsert.run(fileId, symbol.name, symbol.normalizedName, symbol.qualifiedName, symbol.kind, symbol.containerName, symbol.startLine, symbol.endLine, symbol.signature, symbol.snippet);
      for (const call of document.calls) callInsert.run(fileId, call.calleeName, call.normalizedCallee, call.line, call.snippet);
      for (const item of document.imports) importInsert.run(fileId, item.importedName, item.normalizedName, item.line, item.snippet);
      const pathTokens = normalizeTokens(document.path).join(" ");
      for (const segment of document.segments) {
        const segmentId = Number(segmentInsert.run(fileId, segment.line, segment.snippet).lastInsertRowid);
        ftsInsert.run(segmentId, pathTokens, segment.symbolTokens.join(" "), segment.tokens.join(" "));
      }
    }
    database.exec("COMMIT; PRAGMA optimize;");
    const integrity = database.prepare("PRAGMA integrity_check").get();
    if (integrity.integrity_check !== "ok") throw contractError("DATA_ROOT_UNAVAILABLE", "The project-code lexical generation failed integrity validation.", 503);
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  } finally { database.close(); }
}

