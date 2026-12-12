#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPrivateKey, createPublicKey, verify } from 'node:crypto';

const run = (bin, args) => execFileSync(bin, args, { encoding: 'utf8' }).trim();
const xml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
export function httpsURL(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https:\/\/(?![^/?#]*@)[^/?#]/i.test(value) || /[\s\\#]|%(?![\da-f]{2})/i.test(value) || url.username || url.password) {
    throw new Error('Update URLs must use HTTPS without credentials or fragments');
  }
  return url.href;
}
export function publicKey(value) {
  const bytes = Buffer.from(value ?? '', 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== value) {
    throw new Error('A 32-byte base64 Ed25519 public key is required');
  }
  // The top bit is the sign of x. Reject noncanonical y and 0, ±1.
  bytes[31] &= 0x7f;
  const y = BigInt('0x' + bytes.reverse().toString('hex'));
  if (y <= 1n || y >= (1n << 255n) - 20n) throw new Error('Invalid Ed25519 public key encoding');
  return value;
}
export function clientConfiguration(env, required = false) {
  const { CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: key } = env;
  if (!required && !feed && !key) return null;
  if (!feed || !key) throw new Error('Set both CORPTIE_UPDATE_FEED_URL and CORPTIE_UPDATE_PUBLIC_KEY');
  return { feed: httpsURL(feed), key: publicKey(key) };
}
export function keyMatches(seedText, expectedPublicKey) {
  const seed = Buffer.from(seedText.trim(), 'base64');
  if (seed.length !== 32 || seed.toString('base64') !== seedText.trim()) throw new Error('Use a 32-byte base64 Ed25519 seed file');
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const derived = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  if (derived !== publicKey(expectedPublicKey)) throw new Error('Signing key does not match the app public key');
}
function validateVersion(version, build) {
  if (!/^\d+(\.\d+)*$/.test(build) || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid update version');
}
function archiveName(version, build) {
  validateVersion(version, build);
  return `Corptie-${version}-${build}.zip`;
}
function downloadBase(env) {
  if (!env.CORPTIE_UPDATE_DOWNLOAD_BASE_URL) throw new Error('Set CORPTIE_UPDATE_DOWNLOAD_BASE_URL for a signed update');
  const base = httpsURL(env.CORPTIE_UPDATE_DOWNLOAD_BASE_URL);
  if (base.includes('?')) throw new Error('Update download base URL cannot contain a query');
  return base.replace(/\/$/, '');
}
export function appcast({ version, build, url, signature, length, notes = '' }) {
  validateVersion(version, build);
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signature) || !Number.isSafeInteger(length) || length <= 0) throw new Error('Invalid update signature or size');
  return `<?xml version="1.0" encoding="utf-8"?>\n<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel><title>Corptie Updates</title><item><title>${xml(version)}</title><description>${xml(notes)}</description><sparkle:version>${xml(build)}</sparkle:version><sparkle:shortVersionString>${xml(version)}</sparkle:shortVersionString><sparkle:minimumSystemVersion>14.0.0</sparkle:minimumSystemVersion><enclosure url="${xml(httpsURL(url))}" sparkle:edSignature="${xml(signature)}" length="${length}" type="application/octet-stream"/></item></channel></rss>\n`;
}

// Check the exact pair selected for upload against the release inputs, using
// only the public key. A stale feed, a renamed ZIP or a modified byte must fail.
export function verifyRelease(output, version, build, env) {
  const { key } = clientConfiguration(env, true);
  const name = archiveName(version, build);
  const archive = path.join(output, name);
  const manifest = path.join(output, 'appcast.xml');
  const feed = fs.readFileSync(manifest, 'utf8');
  const signature = run('/usr/bin/xmllint', ['--nonet', '--xpath', 'string(/rss/channel/item/enclosure/@*[local-name()="edSignature"])', manifest]);
  const expected = appcast({
    version, build, signature, url: `${downloadBase(env)}/${name}`,
    length: fs.statSync(archive).size, notes: env.CORPTIE_UPDATE_RELEASE_NOTES,
  });
  if (feed !== expected) throw new Error('Update manifest does not match the release');
  const signingKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key, 'base64').toString('base64url') } });
  if (!verify(null, fs.readFileSync(archive), signingKey, Buffer.from(signature, 'base64'))) throw new Error('Invalid ZIP signature');
}

function main([command, ...args]) {
  const env = process.env;
  if (command === 'preflight') {
    const signed = args[0] === '--signed-update';
    if (args.length > 1 || (args.length && !signed)) throw new Error('Usage: package-macos-installer.sh [--signed-update]');
    clientConfiguration(env, signed);
    if (signed) {
      downloadBase(env);
      if (!env.CORPTIE_UPDATE_PRIVATE_KEY_FILE || !env.CORPTIE_SPARKLE_SIGN_UPDATE) throw new Error('Set CORPTIE_UPDATE_PRIVATE_KEY_FILE and CORPTIE_SPARKLE_SIGN_UPDATE');
    }
    return;
  }
  if (command === 'verify') {
    const [directory, version, build] = args;
    return verifyRelease(directory, version, build, env);
  }
  const [app, output] = args;
  if (!app || !['configure', 'archive'].includes(command)) throw new Error('Usage: macos-update.mjs configure APP | archive APP OUTPUT | verify OUTPUT VERSION BUILD');
  const plist = path.join(app, 'Contents/Info.plist');
  const get = key => run('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist]);
  if (get('CFBundleIdentifier') !== 'com.corptie.mac') throw new Error('Only the production Corptie bundle can use this update channel');
  if (command === 'configure') {
    const config = clientConfiguration(env);
    if (!config) {
      console.warn('Warning: this build cannot check for updates. Set CORPTIE_UPDATE_FEED_URL and CORPTIE_UPDATE_PUBLIC_KEY to enable Sparkle.');
      return;
    }
    for (const [name, value] of [['SUFeedURL', config.feed], ['SUPublicEDKey', config.key]]) {
      run('/usr/bin/plutil', ['-replace', name, '-string', value, plist]);
    }
    run('/usr/bin/plutil', ['-replace', 'SUEnableAutomaticChecks', '-bool', 'YES', plist]);
    run('/usr/bin/plutil', ['-replace', 'SUVerifyUpdateBeforeExtraction', '-bool', 'YES', plist]);
    return;
  }
  if (!output) throw new Error('An archive output directory is required');
  const feedURL = httpsURL(get('SUFeedURL'));
  const key = publicKey(get('SUPublicEDKey'));
  const config = clientConfiguration(env);
  if (config && (config.feed !== feedURL || config.key !== key)) throw new Error('Packaged update configuration differs from release inputs');
  // Always use a file key. Never fall through to Sparkle Keychain discovery.
  const keyFile = env.CORPTIE_UPDATE_PRIVATE_KEY_FILE;
  const signTool = env.CORPTIE_SPARKLE_SIGN_UPDATE;
  if (!keyFile || !signTool || !fs.statSync(keyFile).isFile()) throw new Error('Set CORPTIE_UPDATE_PRIVATE_KEY_FILE and CORPTIE_SPARKLE_SIGN_UPDATE');
  keyMatches(fs.readFileSync(keyFile, 'utf8'), key);
  const version = get('CFBundleShortVersionString');
  const build = get('CFBundleVersion');
  const name = archiveName(version, build);
  const url = `${downloadBase(env)}/${name}`;
  fs.mkdirSync(output, { recursive: true });
  const archive = path.join(output, name);
  run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, archive]);
  const signature = run(signTool, ['--ed-key-file', keyFile, '-p', archive]);
  run(signTool, ['--ed-key-file', keyFile, '--verify', archive, signature]);
  const feed = appcast({ version, build, url, signature, length: fs.statSync(archive).size, notes: env.CORPTIE_UPDATE_RELEASE_NOTES });
  fs.writeFileSync(path.join(output, 'appcast.xml'), feed);
  console.log(`Created signed update ${name} and appcast.xml (local only)`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
