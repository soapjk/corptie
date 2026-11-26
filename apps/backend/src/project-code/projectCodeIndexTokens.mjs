export function normalizeIdentifier(value) {
  return String(value).normalize("NFKC").toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, "");
}

export function queryIdentifier(value) {
  const identifiers = String(value).match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [];
  const ignored = new Set(["who", "calls", "caller", "usage", "uses", "find", "where"]);
  const selected = identifiers.filter((item) => !ignored.has(item.toLocaleLowerCase("en-US"))).at(-1);
  return normalizeIdentifier(selected ?? value);
}

export function normalizeTokens(value) {
  const expanded = String(value).normalize("NFKC").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
  return [...new Set(expanded.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]{2,}/gu) ?? [])].slice(0, 20_000);
}

const bilingualConcepts = new Map([
  ["恢复", ["restore", "resume", "recover"]], ["会话", ["session"]], ["阅读", ["read", "viewport"]], ["位置", ["position", "viewport", "scroll"]],
  ["创建", ["create"]], ["任务", ["task"]], ["立即", ["start", "immediate"]], ["启动", ["start"]], ["工作", ["project"]],
  ["描述", ["description"]], ["上下文", ["context", "prompt"]], ["消息", ["message", "chat"]], ["验收", ["acceptance"]],
  ["调用", ["call", "caller", "usage"]]
]);

export function expandQueryTokens(value) {
  const tokens = normalizeTokens(value);
  for (const [term, translations] of bilingualConcepts) if (String(value).includes(term)) tokens.push(...translations);
  return [...new Set(tokens)].slice(0, 64);
}

export function resultFromRow(row, score) {
  return { path: row.path, line: Number(row.line), symbol: row.symbol ?? null, kind: row.kind, score, snippet: row.snippet };
}

export function deduplicateResults(results) {
  const seen = new Set();
  return results.filter((result) => {
    const key = `${result.path}\0${result.line}\0${result.symbol}\0${result.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

