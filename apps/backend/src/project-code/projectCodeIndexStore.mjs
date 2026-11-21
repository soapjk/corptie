import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { buildLexicalIndex, queryLexicalIndex, closeLexicalWorkers } from "./projectCodeLexicalPort.mjs";
import { normalizeIdentifier, normalizeTokens, expandQueryTokens, deduplicateResults } from "./projectCodeIndexTokens.mjs";
import { contractError, hashCanonical, sha256Hex } from "./projectCodeContracts.mjs";

const CATALOG_SCHEMA = 1;
const TEXT_SYMBOL_SCHEMA = 5;
const RANKING_VERSION = "project-code-ranking/v2";

export class ProjectCodeIndexStore {
  constructor(options = {}) {
    if (typeof options.dataRoot !== "string" || !options.dataRoot.trim()) throw new TypeError("ProjectCodeIndexStore requires dataRoot.");
    this.dataRoot = resolve(options.dataRoot);
    this.requireExternal = options.requireExternal !== false;
    this.maxBytes = options.maxBytes ?? 8 * 1024 * 1024 * 1024;
    this.maxCachedWorktrees = options.maxCachedWorktrees ?? 32;
    this.maxLoadedGenerations = options.maxLoadedGenerations ?? 4;
    this.singleFlights = new Map();
    this.loadedLayers = new Map();
    this.layerStates = new Map();
    this.latestCatalogByWorktree = new Map();
    this.latestTextByWorktree = new Map();
    this.io = options.io ?? {};
    this.initialization = null;
    this.readiness = Object.freeze({ status: "uninitialized", code: null });
    this.stats = { opens: 0, builds: 0, l1Builds: 0, l2Builds: 0 };
  }

  async initialize() {
    if (!this.initialization) {
      this.initialization = this.#initialize().catch((error) => {
        this.readiness = Object.freeze({ status: "unavailable", code: error?.code ?? "DATA_ROOT_UNAVAILABLE" });
        throw error;
      });
    }
    return this.initialization;
  }

  getReadiness() {
    return this.readiness;
  }

  async ensureLayer(snapshot, layer, options = {}) {
    if (layer !== "L1" && layer !== "L2") throw new TypeError(`Unsupported index layer ${layer}.`);
    const key = `${snapshot.receipt.sourceFingerprint}:${layer}`;
    if (!this.singleFlights.has(key)) {
      const started = performance.now();
      this.#setLayerState(key, { status: "building", startedAt: new Date().toISOString(), durationMs: null, errorCode: null });
      this.singleFlights.set(key, this.#ensureLayer(snapshot, layer, options)
        .then((result) => {
          this.#setLayerState(key, {
            status: "ready",
            startedAt: this.layerStates.get(key)?.startedAt ?? null,
            durationMs: elapsedMilliseconds(started),
            errorCode: null
          });
          return result;
        })
        .catch((error) => {
          this.#setLayerState(key, {
            status: "failed",
            startedAt: this.layerStates.get(key)?.startedAt ?? null,
            durationMs: elapsedMilliseconds(started),
            errorCode: error?.code ?? "DATA_ROOT_UNAVAILABLE"
          });
          throw error;
        })
        .finally(() => this.singleFlights.delete(key)));
    }
    return this.singleFlights.get(key);
  }

  readyLayer(snapshot, layer) {
    const key = `${snapshot.receipt.sourceFingerprint}:${layer}`;
    const index = this.loadedLayers.get(key);
    if (!index || this.layerStates.get(key)?.status !== "ready") return null;
    this.loadedLayers.delete(key);
    this.loadedLayers.set(key, index);
    return Object.freeze({ index, indexHit: true, incremental: true });
  }

  layerState(snapshot, layer) {
    const key = `${snapshot.receipt.sourceFingerprint}:${layer}`;
    return this.layerStates.get(key) ?? Object.freeze({ status: "uninitialized", startedAt: null, durationMs: null, errorCode: null });
  }

  warmLayer(snapshot, layer, options = {}) {
    return this.ensureLayer(snapshot, layer, options);
  }

  #setLayerState(key, value) {
    lruSet(this.layerStates, key, Object.freeze(value), Math.max(8, this.maxLoadedGenerations * 4));
  }

  async readLayer(snapshot, layer) {
    await this.initialize();
    const cacheKey = `${snapshot.receipt.sourceFingerprint}:${layer}`;
    const cached = this.loadedLayers.get(cacheKey);
    if (cached) {
      this.loadedLayers.delete(cacheKey);
      this.loadedLayers.set(cacheKey, cached);
      return cached;
    }
    this.stats.opens += 1;
    const directory = this.#snapshotDirectory(snapshot);
    const name = layer === "L1" ? "catalog.json" : "text-symbol.json";
    try {
      const value = JSON.parse(await readFile(join(directory, name), "utf8"));
      if (layer === "L2") {
        const databasePath = join(directory, "lexical.sqlite");
        await access(databasePath, constants.R_OK);
        const loaded = Object.freeze({ ...value, databasePath });
        lruSet(this.loadedLayers, cacheKey, loaded, this.maxLoadedGenerations);
        return loaded;
      }
      lruSet(this.loadedLayers, cacheKey, value, this.maxLoadedGenerations);
      return value;
    } catch (error) {
      if (error?.code === "ENOENT") return this.#readLegacyLayer(snapshot, layer);
      throw dataRootError(error);
    }
  }

  async #readLegacyLayer(snapshot, layer) {
    const name = layer === "L1" ? "catalog.json" : "text-symbol.json";
    try {
      return JSON.parse(await readFile(join(this.#legacySnapshotDirectory(snapshot), name), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw dataRootError(error);
    }
  }

  snapshotDirectory(snapshot) {
    return this.#snapshotDirectory(snapshot);
  }

  async #ensureLayer(snapshot, layer, options) {
    throwIfAborted(options.signal);
    await this.initialize();
    const existing = await this.readLayer(snapshot, layer);
    if (existing) return Object.freeze({ index: existing, indexHit: true, incremental: true });
    if (layer === "L2") await this.ensureLayer(snapshot, "L1", options);
    this.stats.builds += 1;
    this.stats[layer === "L1" ? "l1Builds" : "l2Builds"] += 1;
    const directory = this.#snapshotDirectory(snapshot);
    const staging = `${directory}.staging-${process.pid}-${randomUUID()}`;
    try {
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await atomicJson(join(staging, "journal.json"), { phase: "staging", layer, sourceFingerprint: snapshot.receipt.sourceFingerprint });
      const layerOptions = layer === "L1"
        ? { ...options, previousCatalog: this.latestCatalogByWorktree.get(snapshot.receipt.worktreeId) ?? null }
        : { ...options, previousIndex: options.previousIndex ?? this.latestTextByWorktree.get(snapshot.receipt.worktreeId) ?? null };
      const value = layer === "L1"
        ? await buildCatalog(snapshot, layerOptions)
        : await buildTextSymbol(snapshot, await this.readLayer(snapshot, "L1"), layerOptions);
      const fileName = layer === "L1" ? "catalog.json" : "text-symbol.json";
      await this.#reserveCapacity(value, layer);
      await atomicJson(join(staging, fileName), value);
      if (layer === "L2") await buildLexicalIndex({ databasePath: join(staging, "lexical.sqlite"),
        indexJsonPath: join(staging, fileName), generationHash: value.generationHash }, { signal: options.signal });
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (layer === "L2") await rename(join(staging, "lexical.sqlite"), join(directory, "lexical.sqlite"));
      await rename(join(staging, fileName), join(directory, fileName));
      await rename(join(staging, "journal.json"), join(directory, "journal.json"));
      await rm(staging, { recursive: true, force: true });
      await this.#writeManifest(snapshot, layer, value);
      await atomicJson(join(directory, "journal.json"), { phase: "ready", layer, sourceFingerprint: snapshot.receipt.sourceFingerprint, generationHash: value.generationHash });
      if (layer === "L1") lruSet(this.latestCatalogByWorktree, snapshot.receipt.worktreeId, value, this.maxCachedWorktrees);
      else lruSet(this.latestTextByWorktree, snapshot.receipt.worktreeId, {
        documentsByHash: new Map(value.documents.map((document) => [document.contentHash, document]))
      }, this.maxCachedWorktrees);
      const index = layer === "L2" ? Object.freeze({ ...value, databasePath: join(directory, "lexical.sqlite") }) : value;
      lruSet(this.loadedLayers, `${snapshot.receipt.sourceFingerprint}:${layer}`, index, this.maxLoadedGenerations);
      return Object.freeze({ index, indexHit: false, incremental: value.reusedFileCount > 0 });
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      if (error?.name === "AbortError") throw error;
      throw dataRootError(error);
    }
  }

  async #writeManifest(snapshot, layer, value) {
    const directory = this.#snapshotDirectory(snapshot);
    let manifest = {};
    try { manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")); } catch {}
    manifest = {
      schemaVersion: 5,
      repositoryId: snapshot.receipt.repositoryId,
      worktreeId: snapshot.receipt.worktreeId,
      sourceFingerprint: snapshot.receipt.sourceFingerprint,
      layers: { ...(manifest.layers ?? {}), [layer]: value.generationHash },
      updatedAt: new Date().toISOString()
    };
    await atomicJson(join(directory, "manifest.json"), manifest);
  }

  async #initialize() {
    try {
      const parent = await realpath(dirname(this.dataRoot));
      if (this.requireExternal && process.platform === "darwin" && !parent.startsWith("/Volumes/")) {
        throw contractError("DATA_ROOT_UNAVAILABLE", "Project-code indexes require a configured external dataRoot.", 503);
      }
      await access(parent, constants.R_OK | constants.W_OK);
      try {
        const before = await lstat(this.dataRoot);
        if (before.isSymbolicLink()) throw contractError("DATA_ROOT_UNAVAILABLE", "The project-code index root cannot be a symbolic link.", 503);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });
      const root = await realpath(this.dataRoot);
      const parentPrefix = `${parent}/`;
      if (root !== parent && !root.startsWith(parentPrefix)) {
        throw contractError("DATA_ROOT_UNAVAILABLE", "The project-code index root escaped its configured dataRoot.", 503);
      }
      const info = await lstat(root);
      if (!info.isDirectory() || info.isSymbolicLink()) throw contractError("DATA_ROOT_UNAVAILABLE", "The project-code index root is invalid.", 503);
      await access(root, constants.R_OK | constants.W_OK);
      this.readiness = Object.freeze({ status: "ready", canonicalRoot: root, code: null });
      return this.readiness;
    } catch (error) {
      throw dataRootError(error);
    }
  }

  #snapshotDirectory(snapshot) {
    const repositoryHash = sha256Hex(Buffer.from(snapshot.receipt.repositoryId));
    const worktreeHash = sha256Hex(Buffer.from(snapshot.receipt.worktreeId));
    return join(this.dataRoot, "indexes", "project-code", "v5", "repositories", repositoryHash,
      "worktrees", worktreeHash, "generations", snapshot.receipt.sourceFingerprint);
  }

  #legacySnapshotDirectory(snapshot) {
    const repositoryHash = sha256Hex(Buffer.from(snapshot.receipt.repositoryId));
    const worktreeHash = sha256Hex(Buffer.from(snapshot.receipt.worktreeId));
    return join(this.dataRoot, "indexes", "project-code", "v4", "repositories", repositoryHash,
      "worktrees", worktreeHash, "snapshots", snapshot.receipt.sourceFingerprint);
  }

  async #reserveCapacity(value, layer) {
    const root = join(this.dataRoot, "indexes", "project-code", "v5");
    const current = await directoryBytes(root).catch(() => 0);
    const serialized = Buffer.byteLength(JSON.stringify(value));
    const estimate = layer === "L2" ? serialized * 3 : serialized;
    if (current + estimate > this.maxBytes) {
      throw contractError("REPOSITORY_LIMIT", "Project-code index capacity limit was exceeded before generation publication.", 413);
    }
  }
}

async function buildCatalog(snapshot, options = {}) {
  const files = [];
  let reusedFileCount = 0;
  const previousByPath = new Map((options.previousCatalog?.files ?? []).map((file) => [file.path, file]));
  const changedPaths = new Set((snapshot.overlayEntries ?? []).flatMap((entry) => [entry.path, entry.oldPath].filter(Boolean)));
  for (const candidate of snapshot.candidates) {
    throwIfAborted(options.signal);
    if (candidate.byteLength > (options.maxFileBytes ?? 1024 * 1024)) continue;
    const previous = previousByPath.get(candidate.path);
    if (previous && !changedPaths.has(candidate.path) && previous.byteLength === candidate.byteLength) {
      files.push(previous);
      reusedFileCount += 1;
    } else {
      const content = await stableRead(candidate.absolutePath);
      files.push({ path: candidate.path, language: candidate.language, byteLength: content.byteLength, contentHash: sha256Hex(content) });
    }
  }
  files.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  const generationHash = hashCanonical({ schema: CATALOG_SCHEMA, files });
  return Object.freeze({
    schemaVersion: CATALOG_SCHEMA,
    sourceFingerprint: snapshot.receipt.sourceFingerprint,
    files,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.byteLength, 0),
    reusedFileCount,
    generationHash
  });
}

async function buildTextSymbol(snapshot, catalog, options = {}) {
  const documents = [];
  let reusedFileCount = 0;
  const previous = options.previousIndex?.documentsByHash ?? new Map();
  for (const file of catalog.files) {
    throwIfAborted(options.signal);
    const cached = previous.get?.(file.contentHash);
    if (cached) {
      documents.push({ ...cached, path: file.path });
      reusedFileCount += 1;
      continue;
    }
    const candidate = snapshot.candidates.find((entry) => entry.path === file.path);
    const text = (await stableRead(candidate.absolutePath)).toString("utf8");
    const indexed = indexSourceFile(text, file.path, file.language);
    documents.push({
      path: file.path,
      language: file.language,
      contentHash: file.contentHash,
      ...indexed
    });
  }
  const serializable = {
    schemaVersion: TEXT_SYMBOL_SCHEMA,
    rankingVersion: RANKING_VERSION,
    sourceFingerprint: snapshot.receipt.sourceFingerprint,
    languageIndexerVersions: Object.fromEntries([...new Set(documents.map((document) => document.language))].map((language) => [language, "regex-fallback/v2"])),
    documents,
    fileCount: documents.length,
    reusedFileCount
  };
  return Object.freeze({ ...serializable, generationHash: hashCanonical(serializable) });
}

export async function queryTextSymbolIndex(index, query, options = {}) {
  throwIfAborted(options.signal);
  if (!index?.databasePath) return queryLegacyTextSymbolIndex(index, query, options);
  return queryLexicalIndex({ databasePath: index.databasePath, query,
    limit: options.limit ?? 50, includeText: options.includeText === true }, { signal: options.signal });
}

export async function closeProjectCodeQueryConnections() {
  await closeLexicalWorkers();
}

function queryLegacyTextSymbolIndex(index, query, options = {}) {
  const needle = normalizeIdentifier(query);
  const queryTokens = expandQueryTokens(query);
  const results = [];
  for (const document of index?.documents ?? []) {
    for (const symbol of document.symbols ?? []) {
      const normalized = normalizeIdentifier(symbol.name);
      if (normalized === needle || normalized.includes(needle)) results.push({ path: document.path, line: symbol.line ?? symbol.startLine, symbol: symbol.name, kind: symbol.kind, score: normalized === needle ? 1 : 0.88, snippet: symbol.snippet });
    }
    for (const segment of document.segments ?? []) {
      const overlap = queryTokens.filter((token) => segment.tokens.includes(token)).length;
      if (overlap) results.push({ path: document.path, line: segment.line, symbol: null, kind: "text", score: Math.min(0.78, overlap / queryTokens.length), snippet: segment.snippet });
    }
    if (!document.segments && Array.isArray(document.tokens)) {
      const overlap = queryTokens.filter((token) => document.tokens.includes(token)).length;
      if (overlap) results.push({ path: document.path, line: document.symbols?.[0]?.line ?? 1,
        symbol: null, kind: "text", score: Math.min(0.7, overlap / queryTokens.length),
        snippet: document.symbols?.[0]?.snippet ?? "Legacy v4 document match" });
    }
  }
  return deduplicateResults(results).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, options.limit ?? 50);
}

function indexSourceFile(text, path, language) {
  const lines = text.split(/\r?\n/);
  const lineOffsets = sourceLineOffsets(text);
  const symbols = extractSymbols(text, language, lines, lineOffsets);
  const calls = extractCalls(text, symbols, lines, lineOffsets);
  const imports = extractImports(text, lines, lineOffsets);
  const symbolLines = new Set(symbols.map((symbol) => symbol.line));
  const segments = [];
  for (let index = 0; index < lines.length && segments.length < 20_000; index += 1) {
    const snippet = lines[index].trim().slice(0, 240);
    if (!snippet) continue;
    const tokens = normalizeTokens(snippet);
    if (tokens.length === 0) continue;
    segments.push({ line: index + 1, snippet, tokens, symbolTokens: symbolLines.has(index + 1) ? normalizeTokens(snippet) : [] });
  }
  return { symbols, calls, imports, segments, parserQuality: "fallback" };
}

function extractSymbols(text, language, lines, lineOffsets) {
  const patterns = language === "swift"
    ? [[/\b(class|struct|enum|protocol|func|var|let)\s+([\p{L}_][\p{L}\p{N}_]*)/gu, { func: "function", var: "property", let: "property" }]]
    : [[/\b(class|interface|enum|function|const|let|var|def|fn|func)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu, { def: "function", fn: "function", func: "function", const: "property", let: "property", var: "property", interface: "protocol" }]];
  const symbols = [];
  for (const [pattern, mapping] of patterns) {
    for (const match of text.matchAll(pattern)) {
      const line = lineNumberAtOffset(lineOffsets, match.index);
      const declaration = match[1];
      const name = match[2];
      symbols.push({ name, normalizedName: normalizeIdentifier(name), qualifiedName: null, containerName: null,
        kind: /test/i.test(name) ? "test" : mapping[declaration] ?? declaration,
        line, startLine: line, endLine: null, signature: lineAt(lines, line), snippet: lineAt(lines, line) });
    }
  }
  return symbols;
}

function extractCalls(text, symbols, lines, lineOffsets) {
  const declarationOffsets = new Set(symbols.map((symbol) => `${symbol.line}:${symbol.name}`));
  const calls = [];
  const pattern = /\b([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/gu;
  const ignored = new Set(["if", "for", "while", "switch", "catch", "function", "func", "def", "fn"]);
  for (const match of text.matchAll(pattern)) {
    if (ignored.has(match[1])) continue;
    const line = lineNumberAtOffset(lineOffsets, match.index);
    if (declarationOffsets.has(`${line}:${match[1]}`)) continue;
    calls.push({ calleeName: match[1], normalizedCallee: normalizeIdentifier(match[1]), line, snippet: lineAt(lines, line) });
  }
  return calls.slice(0, 50_000);
}

function extractImports(text, lines, lineOffsets) {
  const imports = [];
  const pattern = /^\s*(?:import|from|use)\s+([^;\n]+)/gmu;
  for (const match of text.matchAll(pattern)) {
    const line = lineNumberAtOffset(lineOffsets, match.index);
    const importedName = match[1].trim().slice(0, 256);
    imports.push({ importedName, normalizedName: normalizeIdentifier(importedName), line, snippet: lineAt(lines, line) });
  }
  return imports;
}

function lruSet(map, key, value, maximum) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maximum) map.delete(map.keys().next().value);
}

function sourceLineOffsets(text) {
  const offsets = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) offsets.push(index + 1);
  }
  return offsets;
}

function lineNumberAtOffset(offsets, offset) {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle] <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function lineAt(lines, line) {
  return (lines[line - 1] ?? "").trim().slice(0, 240);
}

async function stableRead(path) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = await handle.stat();
      const content = await handle.readFile();
      const after = await handle.stat();
      if (before.ino === after.ino && before.dev === after.dev && before.size === after.size && before.mtimeMs === after.mtimeMs) return content;
    } finally { await handle.close(); }
  }
  throw contractError("SOURCE_SNAPSHOT_STALE", "Source changed while an index generation was being built.");
}

async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${randomUUID()}`);
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

async function directoryBytes(root) {
  let bytes = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    bytes += entry.isDirectory() ? await directoryBytes(path) : (await stat(path)).size;
  }
  return bytes;
}

function dataRootError(error) {
  if (error?.code === "REPOSITORY_LIMIT" || error?.code === "DATA_ROOT_UNAVAILABLE") return error;
  const wrapped = contractError("DATA_ROOT_UNAVAILABLE", "The configured external dataRoot is unavailable for project-code indexes.", 503);
  wrapped.causeCode = error?.code ?? "UNKNOWN";
  return wrapped;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error("Project-code index operation was cancelled.");
  error.name = "AbortError";
  error.code = "QUERY_CANCELLED";
  throw error;
}

function elapsedMilliseconds(started) {
  return Math.max(0, Number((performance.now() - started).toFixed(3)));
}
