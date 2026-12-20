import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const distributions = ["ubuntu", "centos", "debian", "fedora", "arch", "rhel", "rocky", "almalinux", "opensuse", "linuxmint"];
const icons = ["mac", "mac-mini", "mac-studio", "mac-pro", "imac", "macbook", "macbook-air", "macbook-pro", "macbook-neo",
  "iphone", "ipad", "windows", "linux", ...distributions];

// This is display metadata only. Never forward arbitrary client input as a resource name.
export function deviceIcon(value) {
  return icons.includes(value) ? value : undefined;
}

export function linuxIcon(release) {
  const id = /^ID=["']?([a-z0-9._-]+)["']?\s*$/m.exec(release)?.[1];
  if (id === "opensuse-leap" || id === "opensuse-tumbleweed") return "opensuse";
  return distributions.includes(id) ? id : "linux";
}

export function macIcon(model) {
  for (const [key, family] of Object.entries({
    Macmini: "mac-mini", MacPro: "mac-pro", iMac: "imac",
    MacBookAir: "macbook-air", MacBookPro: "macbook-pro", MacBook: "macbook"
  })) if (model.startsWith(key)) return family;
  const families = {
    "mac-mini": ["14,3", "14,12", "16,10", "16,11", "17,16", "18,5"],
    "mac-studio": ["13,1", "13,2", "14,13", "14,14", "15,14", "16,9", "17,14", "17,15"],
    "mac-pro": ["14,8"],
    "macbook-neo": ["17,5"],
    imac: ["15,4", "15,5", "16,2", "16,3", "18,3", "18,4"],
    "macbook-air": ["14,2", "14,15", "15,12", "15,13", "16,12", "16,13", "17,3", "17,4"],
    "macbook-pro": ["14,5", "14,6", "14,7", "14,9", "14,10", "15,3", "15,6", "15,7", "15,8", "15,9",
      "15,10", "15,11", "16,1", "16,5", "16,6", "16,7", "16,8", "17,2", "17,6", "17,7", "17,8",
      "17,9", "17,10", "17,11", "17,12", "17,13", "18,1"]
  };
  if (model.startsWith("Mac")) {
    for (const [key, ids] of Object.entries(families)) if (ids.includes(model.slice(3))) return key;
  }
  return "mac";
}

async function detectHost() {
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") {
    const release = await readFile("/etc/os-release", "utf8")
      .catch(() => readFile("/usr/lib/os-release", "utf8")).catch(() => "");
    return linuxIcon(release);
  }
  if (process.platform === "darwin") {
    const result = await promisify(execFile)("/usr/sbin/sysctl", ["-n", "hw.model"], { timeout: 2000 }).catch(() => null);
    return macIcon(result?.stdout.trim() ?? "");
  }
  return "computer";
}

export const localDeviceIcon = detectHost();
