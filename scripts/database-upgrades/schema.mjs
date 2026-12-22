export function schemaObjects(db) {
  // SQLite recreates the sequence, constraint indexes and FTS backing tables
  // from their owners. Include the virtual tables themselves and all user DDL.
  return db.prepare(`
    SELECT type, name, sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
      AND tbl_name NOT IN (SELECT name FROM pragma_table_list WHERE schema='main' AND type='shadow')
    ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'view' THEN 2 WHEN 'index' THEN 3 ELSE 4 END, name
  `).all();
}

// Preserve quoted literals, expressions, index key order, CHECKs and trigger
// bodies. An ALTER ADD COLUMN may put a named column at the end of the table.
// Only reorder complete top-level definitions on ordinary tables.
function definition({ type, sql }) {
  const tokens = sql.match(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|[\w$\u0080-\uFFFF]+|[^\s]/gu)
    .filter(token => !token.startsWith("--") && !token.startsWith("/*"));
  if (type !== "table" || tokens[1].toUpperCase() === "VIRTUAL") return tokens;
  const start = tokens.indexOf("(");
  const end = tokens.lastIndexOf(")");
  const parts = [[]];
  let depth = 0;
  for (const token of tokens.slice(start + 1, end)) {
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (token === "," && depth === 0) parts.push([]);
    else parts.at(-1).push(token);
  }
  return [tokens.slice(0, start), parts.map(part => JSON.stringify(part)).sort(), tokens.slice(end + 1)];
}

export function snapshotSchema(db) {
  const schema = new Map();
  const columns = db.prepare("SELECT name, type, [notnull], dflt_value, pk, hidden FROM pragma_table_xinfo(?)");
  for (const object of schemaObjects(db)) {
    if (object.type === "table") {
      const order = [];
      for (const { name, ...attributes } of columns.all(object.name)) {
        const key = `${object.name}.${name}`;
        schema.set(`column ${key}`, JSON.stringify(attributes));
        // v45 adds this column at the end and accesses it by name. Other
        // tables can use positional INSERTs (e.g. execution_checklist_plans).
        if (key !== "project_session_startup_operations.requested_service_tier") order.push(name);
      }
      schema.set(`column order ${object.name}`, JSON.stringify(order));
    }
    schema.set(`${object.type} ${object.name}`, JSON.stringify(definition(object)));
  }
  return schema;
}

export function schemaDifferences(expected, actual) {
  const differences = [];
  for (const [key, value] of expected) {
    if (!actual.has(key)) differences.push(`missing ${key}`);
    else if (actual.get(key) !== value) differences.push(`changed ${key}`);
  }
  for (const key of actual.keys()) {
    if (!expected.has(key)) differences.push(`unexpected ${key}`);
  }
  return differences;
}
