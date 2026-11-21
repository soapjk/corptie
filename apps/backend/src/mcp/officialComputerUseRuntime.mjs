import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { prepareOfficialBrokerAdapter } from "../application/officialComputerUseAdapter.mjs";

const entry = new URL("./officialComputerUseMcpServer.mjs", import.meta.url);

function requireStandaloneHost() {
  if (!process.argv[1] || pathToFileURL(process.argv[1]).href !== entry.href)
    throw new Error("Official Computer Use modules require the standalone MCP process.");
}

export async function buildOfficialEnvironment(options) {
  requireStandaloneHost();
  const modules = options.env.NODE_REPL_NODE_MODULE_DIRS;
  const file = join(modules, "@oai", "cua-repl", "dist/lib/js/oai_js_cua_repl/src/environment.js");
  const {create_launch_environment} = await import(pathToFileURL(file).href);
  return create_launch_environment({...options, instructions_directory:new URL(options.instructions_directory)});
}

export async function createOfficialBroker(packagePath, root, options) {
  requireStandaloneHost();
  const file = await prepareOfficialBrokerAdapter(packagePath, root);
  const {createOfficialCuaReplSession} = await import(pathToFileURL(file).href);
  return createOfficialCuaReplSession(options);
}
