import { cp } from "node:fs/promises";
import { join } from "node:path";

// Both hosts ship the same backend. Never copy a checkout, build cache or
// data directory into a package.
export async function copyBackendPayload(source, destination) {
  for (const name of ["src", "scripts", "resources", "package.json", "package-lock.json",
    "node_modules", "native/corptie_native.node"]) {
    await cp(join(source, name), join(destination, name), { recursive: true, dereference: true });
  }
}
