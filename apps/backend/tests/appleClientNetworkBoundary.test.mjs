import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const baseline = JSON.parse(await readFile(new URL("./fixtures/appleClientNetworkSites.json", import.meta.url)));
const networkSite = /\b(?:URLRequest\s*\(|URLSession\.shared\b|URLSession\s*\(|(?:urlSession|session|transport|probe)\.(?:data|bytes|webSocketTask)\s*\(|endpoint\.request\s*\(|baseURL\.appending(?:PathComponent)?\s*\()/;

async function collect(directory, sites) {
  for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await collect(file, sites);
    else if (file.endsWith(".swift")) {
      const lines = (await readFile(path.join(root, file), "utf8")).split("\n");
      for (const line of lines) {
        if (!line.trimStart().startsWith("//") && networkSite.test(line)) {
          const site = file + " | " + line.trim();
          sites.set(site, (sites.get(site) ?? 0) + 1);
        }
      }
    }
  }
}

test("network boundary recognizes native WebSocket calls", () => {
  assert.match("let socket = session.webSocketTask(with: request)", networkSite);
});

test("Apple app targets introduce no new raw network call sites", async () => {
  const sites = new Map();
  for (const directory of ["apps/ipad/Sources", "apps/macos/Sources"]) await collect(directory, sites);
  const additions = [...sites].filter(([site, count]) => count > (baseline[site] ?? 0));
  assert.deepEqual(additions, [], "Move the operation into CorptieClientCore");
  const retired = Object.keys(baseline).filter(site => (sites.get(site) ?? 0) < baseline[site]);
  assert.deepEqual(retired, [], "Remove migrated sites from the baseline");
});
