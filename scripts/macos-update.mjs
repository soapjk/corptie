#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPrivateKey, createPublicKey, verify } from 'node:crypto';

const run = (bin, args, input) => execFileSync(bin, args, { encoding: 'utf8', input, stdio: 'pipe' }).trim();
const readPlist = (file, input) => JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], input));
const xml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
export function httpsURL(value) {
  // Reject ambiguous spellings that WHATWG URL would repair (e.g. https:///host).
  if (typeof value !== 'string' || !/^https:\/\/[^/?#]+/i.test(value) ||
      /[\s\\#\x00-\x1f\x7f]|%(?![0-9a-f]{2})/i.test(value) || /^https:\/\/[^/?]*@/i.test(value) ||
      !URL.canParse(value)) {
    throw new Error('Update URLs must use absolute HTTPS without credentials or fragments');
  }
  const url = new URL(value);
  if (!url.hostname || url.username || url.password || url.port === '0') throw new Error('Invalid update host or port');
  return url.href;
}

function isBase64(value, bytes) {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(bytes / 3)) return false;
  const data = Buffer.from(value, 'base64');
  return data.length === bytes && data.toString('base64') === value;
}

export function publicKey(value) {
  if (!isBase64(value, 32)) throw new Error('A 32-byte base64 Ed25519 public key is required');
  const bytes = Buffer.from(value, 'base64');
  // The top bit is the sign of x. Reject noncanonical y and 0, ±1.
  bytes[31] &= 0x7f;
  const y = BigInt('0x' + bytes.reverse().toString('hex'));
  if (y <= 1n || y >= (1n << 255n) - 20n) throw new Error('Invalid Ed25519 public key encoding');
  return value;
}

// Only build-time public settings belong in the product. An unconfigured
// installer is usable, but must never silently enable a partial update channel.
export function updateConfiguration({ CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: key }) {
  const feedURL = feed ? httpsURL(feed) : undefined;
  const publicEDKey = key ? publicKey(key) : undefined;
  const missing = [];
  if (!feedURL) missing.push('CORPTIE_UPDATE_FEED_URL');
  if (!publicEDKey) missing.push('CORPTIE_UPDATE_PUBLIC_KEY');
  return { feedURL, publicEDKey, missing };
}

// Packaging must catch an incomplete pair before staging the app. The standalone
// configure command can also disable an existing channel and report absent keys.
export function clientConfiguration(env, required = false) {
  const { feedURL, publicEDKey, missing } = updateConfiguration(env);
  if (!required && missing.length === 2) return null;
  if (missing.length) throw new Error('Set both CORPTIE_UPDATE_FEED_URL and CORPTIE_UPDATE_PUBLIC_KEY');
  return { feed: feedURL, key: publicEDKey };
}

function configure(plist, env) {
  const current = readPlist(plist);
  if (current.CFBundleIdentifier !== 'com.corptie.mac') {
    throw new Error('Only the production Corptie bundle can use this update channel');
  }
  const { feedURL, publicEDKey, missing } = updateConfiguration(env);
  const enabled = missing.length === 0;
  if (!enabled) {
    const mode = missing.length === 2 ? 'GitHub release checks with manual installation' : 'incomplete configuration, updates unavailable';
    console.warn(`Warning: ${mode} (Sparkle disabled, missing ${missing.join(' and ')}).`);
  }
  const settings = {
    SUFeedURL: feedURL,
    SUPublicEDKey: publicEDKey,
    SUEnableAutomaticChecks: enabled,
    SUVerifyUpdateBeforeExtraction: enabled,
  };
  for (const [name, value] of Object.entries(settings)) {
    const exists = Object.hasOwn(current, name);
    if (value === undefined || value === false) {
      if (exists) run('/usr/bin/plutil', ['-remove', name, plist]);
    } else {
      const args = value === true ? ['-bool', 'YES'] : ['-string', value];
      run('/usr/bin/plutil', [exists ? '-replace' : '-insert', name, ...args, plist]);
    }
  }
}

export function keyMatches(seedText, expectedPublicKey) {
  if (!isBase64(seedText.trim(), 32)) throw new Error('Use a 32-byte base64 Ed25519 seed file');
  const seed = Buffer.from(seedText.trim(), 'base64');
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const derived = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  if (derived !== publicKey(expectedPublicKey)) throw new Error('Signing key does not match the app public key');
}

function downloadBase(env) {
  if (!env.CORPTIE_UPDATE_DOWNLOAD_BASE_URL) throw new Error('Set CORPTIE_UPDATE_DOWNLOAD_BASE_URL for a signed update');
  const base = httpsURL(env.CORPTIE_UPDATE_DOWNLOAD_BASE_URL);
  if (base.includes('?')) throw new Error('Update download base URL cannot contain a query');
  return base.replace(/\/$/, '');
}

function checkVersion(version, build) {
  if (!/^\d+(\.\d+)*$/.test(build) || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid update version');
}

export function appcast({ version, build, url, signature, length, notes = '' }) {
  checkVersion(version, build);
  if (!isBase64(signature, 64) || !Number.isSafeInteger(length) || length <= 0) throw new Error('Invalid update signature or size');
  return `<?xml version="1.0" encoding="utf-8"?>\n<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel><title>Corptie Updates</title><item><title>${xml(version)}</title><description>${xml(notes)}</description><sparkle:version>${xml(build)}</sparkle:version><sparkle:shortVersionString>${xml(version)}</sparkle:shortVersionString><sparkle:minimumSystemVersion>14.0.0</sparkle:minimumSystemVersion><enclosure url="${xml(httpsURL(url))}" sparkle:edSignature="${xml(signature)}" length="${length}" type="application/octet-stream"/></item></channel></rss>\n`;
}

export function releaseMetadata(version, build, env) {
  checkVersion(version, build);
  const { feed: feedURL, key: publicEDKey } = clientConfiguration(env, true);
  const name = `Corptie-${version}-${build}.zip`;
  const url = `${downloadBase(env)}/${name}`;
  return { version, build, name, url, feedURL, publicEDKey, notes: env.CORPTIE_UPDATE_RELEASE_NOTES };
}

function checkBundle(info, metadata) {
  if (info.CFBundleIdentifier !== 'com.corptie.mac' ||
      info.CFBundleShortVersionString !== metadata.version || info.CFBundleVersion !== metadata.build ||
      info.SUFeedURL !== metadata.feedURL || info.SUPublicEDKey !== metadata.publicEDKey ||
      info.SUVerifyUpdateBeforeExtraction !== true || info.SUEnableAutomaticChecks !== true) {
    throw new Error('Bundle version or Sparkle configuration does not match the release');
  }
}

// The publisher emits one canonical item. Reconstruct it from trusted inputs
// and the actual archive, accepting only the signature from the manifest.
export function verifySignedUpdate(metadata, feed, bytes) {
  const signature = / sparkle:edSignature="([^"]+)"/.exec(feed)?.[1];
  if (feed !== appcast({ ...metadata, signature, length: bytes.length })) {
    throw new Error('Update manifest appcast.xml does not match the expected release and archive length');
  }
  const x = Buffer.from(publicKey(metadata.publicEDKey), 'base64').toString('base64url');
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
  if (!verify(null, bytes, key, Buffer.from(signature, 'base64'))) {
    throw new Error('The ZIP signature does not match the release public key');
  }
}

function verifyFiles(output, metadata) {
  const archive = path.join(output, metadata.name);
  const feed = path.join(output, 'appcast.xml');
  verifySignedUpdate(metadata, fs.readFileSync(feed, 'utf8'), fs.readFileSync(archive));
  run('/usr/bin/xmllint', ['--nonet', '--noout', feed]);
  const plist = execFileSync('/usr/bin/unzip', ['-p', archive, 'Corptie.app/Contents/Info.plist']);
  checkBundle(readPlist('-', plist), metadata);
}

export function verifyRelease(output, version, build, env) {
  const metadata = releaseMetadata(version, build, env);
  verifyFiles(output, metadata);
  return metadata;
}

function archiveUpdate(app, output, env) {
  const keyFile = env.CORPTIE_UPDATE_PRIVATE_KEY_FILE;
  // Only sign_update needs this path, as an explicit argument.
  delete env.CORPTIE_UPDATE_PRIVATE_KEY_FILE;
  const info = readPlist(path.join(app, 'Contents/Info.plist'));
  // Standalone signing can read the public settings from the app. Explicit
  // release overrides must still match those settings.
  const metadata = releaseMetadata(info.CFBundleShortVersionString, info.CFBundleVersion, {
    CORPTIE_UPDATE_FEED_URL: env.CORPTIE_UPDATE_FEED_URL ?? info.SUFeedURL,
    CORPTIE_UPDATE_PUBLIC_KEY: env.CORPTIE_UPDATE_PUBLIC_KEY ?? info.SUPublicEDKey,
    CORPTIE_UPDATE_DOWNLOAD_BASE_URL: env.CORPTIE_UPDATE_DOWNLOAD_BASE_URL,
    CORPTIE_UPDATE_RELEASE_NOTES: env.CORPTIE_UPDATE_RELEASE_NOTES,
  });
  checkBundle(info, metadata);
  // Never fall through to Keychain discovery or forward signer diagnostics
  // that may include private file contents or paths.
  const signTool = env.CORPTIE_SPARKLE_SIGN_UPDATE ||
    fileURLToPath(new URL('../apps/macos/.build/artifacts/sparkle/Sparkle/bin/sign_update', import.meta.url));
  if (!keyFile) throw new Error('Set CORPTIE_UPDATE_PRIVATE_KEY_FILE');
  let seed;
  try {
    const keyPath = fs.realpathSync(keyFile);
    if (keyPath.startsWith(fs.realpathSync(app) + path.sep)) throw new Error();
    if (!fs.statSync(keyPath).isFile()) throw new Error();
    seed = fs.readFileSync(keyFile, 'utf8');
  } catch {
    throw new Error('Use a readable Sparkle signing seed file outside the app');
  }
  keyMatches(seed, metadata.publicEDKey);
  fs.mkdirSync(output, { recursive: true });
  const stage = fs.mkdtempSync(path.join(output, '.sparkle-'));
  try {
    const archive = path.join(stage, metadata.name);
    run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, archive]);
    let signature;
    try {
      signature = run(signTool, ['--ed-key-file', keyFile, '-p', archive]);
      run(signTool, ['--ed-key-file', keyFile, '--verify', archive, signature]);
    } catch {
      throw new Error('Sparkle sign_update failed. Check CORPTIE_SPARKLE_SIGN_UPDATE and the signing seed file.');
    }
    const feed = appcast({ ...metadata, signature, length: fs.statSync(archive).size });
    fs.writeFileSync(path.join(stage, 'appcast.xml'), feed);
    verifyFiles(stage, metadata);
    for (const file of [metadata.name, 'appcast.xml']) fs.renameSync(path.join(stage, file), path.join(output, file));
    console.log(`Created and verified ${metadata.name} and appcast.xml (local only)`);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function main([command, ...args]) {
  const [target, arg, build] = args;
  if (command === 'preflight') {
    const signed = target === '--signed-update';
    if (args.length > 1 || (args.length && !signed)) throw new Error('Usage: package-macos-installer.sh [--signed-update]');
    clientConfiguration(process.env, signed);
    if (signed) downloadBase(process.env);
    return;
  }
  if (target) {
    if (command === 'configure' && args.length === 1) return configure(path.join(target, 'Contents/Info.plist'), process.env);
    if (command === 'archive' && arg && args.length === 2) return archiveUpdate(target, arg, process.env);
    if (command === 'verify' && arg && build && args.length === 3) {
      const metadata = verifyRelease(target, arg, build, process.env);
      console.log(`Verified appcast.xml and ${metadata.name}`);
      return;
    }
  }
  throw new Error('Usage: macos-update.mjs preflight [--signed-update] | configure APP | archive APP OUTPUT | verify OUTPUT VERSION BUILD');
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
