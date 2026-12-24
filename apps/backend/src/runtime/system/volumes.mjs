import { execFile as execFileCallback } from "node:child_process";
import { join, parse, resolve } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const unavailable = () => Object.assign(new Error("Cannot verify external volume identity."),
  { code: "DATA_ROOT_UNAVAILABLE", statusCode: 409 });

// Drive letters alone are mutable. Accept only a matching volume GUID and
// external bus, never a mapped network drive or an internal partition.
async function windowsVolume(path) {
  const mountPoint = parse(path).root;
  if (!/^[a-z]:\\$/i.test(mountPoint)) throw unavailable();
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$volume = Get-Volume -DriveLetter $env:CORPTIE_DRIVE',
    '$disk = Get-Partition -DriveLetter $env:CORPTIE_DRIVE | Get-Disk',
    '@{ drive=$volume.DriveLetter.ToString(); id=$volume.Path; fs=$volume.FileSystem; bus=$disk.BusType.ToString() } | ConvertTo-Json -Compress'
  ].join("\n");
  try {
    const { stdout } = await execFile(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", command], {
        env: { ...process.env, CORPTIE_DRIVE: mountPoint[0] }, windowsHide: true, timeout: 10000, maxBuffer: 4096
      });
    const volume = JSON.parse(stdout);
    const uuid = volume.id?.match(/^\\\\\?\\Volume\{([a-f\d-]{36})\}\\$/i)?.[1];
    if (!uuid || volume.drive.toUpperCase() !== mountPoint[0].toUpperCase()) throw unavailable();
    return { external: ["USB", "SD", "MMC"].includes(volume.bus), volumeUUID: uuid, mountPoint, filesystemType: volume.fs };
  } catch { throw unavailable(); }
}

export async function inspectVolume(path) {
  if (process.platform === "win32") return windowsVolume(path);
  const match = resolve(path).match(/^\/Volumes\/([^/]+)(?:\/|$)/u);
  if (!match) return { external: false, volumeUUID: null, mountPoint: null, filesystemType: null };
  try {
    const volumeMountPoint = join("/Volumes", match[1]);
    const { stdout } = await execFile("/usr/sbin/diskutil", ["info", "-plist", volumeMountPoint], { maxBuffer: 1024 * 1024 });
    const value = (key) => stdout.match(new RegExp(`<key>${key}<\\/key>\\s*<string>([^<]+)<\\/string>`))?.[1] ?? null;
    const internal = stdout.match(/<key>Internal<\/key>\s*<(true|false)\/>/)?.[1] === "true";
    const reportedMountPoint = value("MountPoint");
    if (reportedMountPoint !== volumeMountPoint) throw new Error("diskutil returned a different mount point");
    return { external: !internal, volumeUUID: value("VolumeUUID") ?? value("DiskUUID"), mountPoint: reportedMountPoint, filesystemType: value("FilesystemType") ?? value("TypeBundle") };
  } catch {
    throw unavailable();
  }
}
