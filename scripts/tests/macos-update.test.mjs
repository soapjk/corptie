import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appcast, httpsURL, keyMatches, releaseMetadata, updateConfiguration, verifySignedUpdate } from '../macos-update.mjs';

const script = fileURLToPath(new URL('../macos-update.mjs', import.meta.url));
const feedURL = 'https://corptie.llmay.cn/updates/macos/stable/appcast.xml';
const base = 'https://example.com/releases/v1.2.3/';

function testKeys() {
  const pair = generateKeyPairSync('ed25519');
  const seed = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64');
  const pub = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  return { privateKey: pair.privateKey, seed, pub };
}

test('update channel rejects insecure or credential-bearing URLs', () => {
  for (const value of ['http://example.com', 'https://user:pass@example.com', 'file:///tmp/feed',
    'https:///appcast.xml', 'https://@example.com/', 'https://example.com/#feed', 'https://bad host',
    'https://example.com:65536/feed', 'https://example.com/%zz', 'https:example.com']) assert.throws(() => httpsURL(value));
});

test('ordinary configuration consumes only public settings and identifies missing values', () => {
  const { pub } = testKeys();
  const feed = { CORPTIE_UPDATE_FEED_URL: feedURL };
  const key = { CORPTIE_UPDATE_PUBLIC_KEY: pub };
  assert.deepEqual(updateConfiguration({
    ...feed, ...key,
    get CORPTIE_UPDATE_PRIVATE_KEY_FILE() { assert.fail('accessed the signing seed'); },
    get CORPTIE_SPARKLE_SIGN_UPDATE() { assert.fail('accessed the signing tool'); },
    get CORPTIE_UPDATE_DOWNLOAD_BASE_URL() { assert.fail('accessed the release URL'); },
  }), { feedURL, publicEDKey: pub, missing: [] });
  assert.deepEqual(updateConfiguration({}).missing, ['CORPTIE_UPDATE_FEED_URL', 'CORPTIE_UPDATE_PUBLIC_KEY']);
  assert.deepEqual(updateConfiguration(key).missing, ['CORPTIE_UPDATE_FEED_URL']);
  assert.deepEqual(updateConfiguration(feed).missing, ['CORPTIE_UPDATE_PUBLIC_KEY']);
  for (const value of ['not-a-key', pub + '\n', Buffer.alloc(31).toString('base64')]) {
    assert.throws(() => updateConfiguration({ ...feed, CORPTIE_UPDATE_PUBLIC_KEY: value }), /Ed25519/);
  }
});

test('archive signing key must match embedded public key', () => {
  const { seed, pub } = testKeys();
  keyMatches(seed, pub);
  assert.throws(() => keyMatches(seed + '!', pub), /seed file/);
  assert.throws(() => keyMatches(Buffer.alloc(32).toString('base64'), pub), /does not match/);
});

test('release verification binds the entire manifest and signed bytes to the expected public settings', () => {
  const { privateKey, pub } = testKeys();
  const env = { CORPTIE_UPDATE_FEED_URL: feedURL, CORPTIE_UPDATE_PUBLIC_KEY: pub, CORPTIE_UPDATE_DOWNLOAD_BASE_URL: base };
  const release = releaseMetadata('1.2.3', '42', env);
  assert.equal(release.url, base + 'Corptie-1.2.3-42.zip');
  for (const field of Object.keys(env)) {
    assert.throws(() => releaseMetadata('1.2.3', '42', { ...env, [field]: undefined }));
  }
  assert.throws(() => releaseMetadata('../x', '42', env), /version/);
  assert.throws(() => releaseMetadata('1.2.3', '42', { ...env, CORPTIE_UPDATE_DOWNLOAD_BASE_URL: base + '?q=1' }));
  const bytes = Buffer.from('fixture');
  const signature = sign(null, bytes, privateKey).toString('base64');
  const feed = appcast({ ...release, signature, length: bytes.length });
  verifySignedUpdate(release, feed, bytes);
  for (const invalid of [
    feed.replace('>42<', '>43<'), feed.replaceAll('1.2.3', '1.2.4'), feed.replace('example.com', 'other.example'),
    feed.replace('length="7"', 'length="6"'), feed.replace('</item>', '</item><item/>'),
    feed.replace(signature, Buffer.alloc(64).toString('base64')),
  ]) assert.throws(() => verifySignedUpdate(release, invalid, bytes));
  assert.throws(() => verifySignedUpdate(release, feed, Buffer.from('Fixture')), /signature/);
  assert.throws(() => verifySignedUpdate({ ...release, publicEDKey: testKeys().pub }, feed, bytes), /signature/);
});

test('feed preserves signed length and escapes release notes', () => {
  const result = appcast({ version: '1.2.3', build: '42', url: 'https://example.com/app.zip?a=1&b=2', signature: Buffer.alloc(64).toString('base64'), length: 123, notes: '<script>hello & bye</script>' });
  assert.match(result, /length="123"/);
  assert.match(result, /<sparkle:version>42<\/sparkle:version>/);
  assert.match(result, /&lt;script&gt;hello &amp; bye/);
  assert.match(result, /a=1&amp;b=2/);
});

test('only an explicit release signs and the publisher verifies before creating a draft', () => {
  const packager = readFileSync(new URL('../package-macos-installer.sh', import.meta.url), 'utf8');
  // Exercise just the real option handling and archive gate, without a build,
  // installation, version counter, credentials or network.
  const options = packager.slice(0, packager.indexOf('ROOT='));
  const gate = packager.match(/if \[\[ "\$\{SIGN_UPDATE\}" == true \]\]; then[\s\S]*?\nfi/)?.[0];
  assert.ok(gate);
  const snippet = `${options}
    ROOT=/test APP_DIR=/test/Corptie.app ARCHIVE_DIR=/test
    if env | grep -q '^CORPTIE_UPDATE_PRIVATE_KEY_FILE='; then exit 70; fi
    node() { [[ "$2" == archive && "$CORPTIE_UPDATE_PRIVATE_KEY_FILE" == fixture ]] && echo signed; }
    ${gate}`;
  const env = {
    PATH: process.env.PATH, CORPTIE_UPDATE_FEED_URL: feedURL, CORPTIE_UPDATE_PUBLIC_KEY: testKeys().pub,
    CORPTIE_UPDATE_DOWNLOAD_BASE_URL: base, CORPTIE_UPDATE_PRIVATE_KEY_FILE: 'fixture',
  };
  const invoke = (args, settings = env) => execFileSync('bash', ['-c', snippet, 'package', ...args], {
    encoding: 'utf8', env: settings, stdio: 'pipe',
  });
  assert.equal(invoke([], {}), '');
  assert.equal(invoke([]), '');
  assert.equal(invoke(['--signed-update']), 'signed\n');
  assert.throws(() => invoke(['--signed-update'], { ...env, CORPTIE_UPDATE_PRIVATE_KEY_FILE: '' }));
  const publish = readFileSync(new URL('../publish-macos-update.sh', import.meta.url), 'utf8');
  assert.match(publish, /package-macos-installer\.sh --signed-update[\s\S]*macos-update\.mjs verify[\s\S]*gh release create/);
});

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'corptie-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'Corptie.app');
  const plist = path.join(app, 'Contents/Info.plist');
  mkdirSync(path.dirname(plist), { recursive: true });
  execFileSync('/usr/bin/plutil', ['-create', 'xml1', plist]);
  for (const [key, value] of Object.entries({
    CFBundleIdentifier: 'com.corptie.mac', CFBundleShortVersionString: '1.2.3', CFBundleVersion: '42',
  })) execFileSync('/usr/bin/plutil', ['-insert', key, '-string', value, plist]);
  const { seed, pub } = testKeys();
  const env = { PATH: process.env.PATH, CORPTIE_UPDATE_FEED_URL: feedURL, CORPTIE_UPDATE_PUBLIC_KEY: pub };
  const invoke = (args, overrides = {}) => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { ...env, ...overrides },
  });
  const info = () => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]));
  const configured = invoke(['configure', app]);
  assert.equal(configured.status, 0, configured.stderr);
  return { root, app, seed, pub, invoke, info };
}

test('macOS installer writes public settings without signing and clears stale configuration', {
  skip: process.platform !== 'darwin',
}, t => {
  const { app, pub, invoke, info } = fixture(t);
  const configured = info();
  assert.equal(configured.SUFeedURL, feedURL);
  assert.equal(configured.SUPublicEDKey, pub);
  assert.equal(configured.SUVerifyUpdateBeforeExtraction, true);
  assert.equal(configured.SUEnableAutomaticChecks, true);
  const partial = invoke(['configure', app], { CORPTIE_UPDATE_PUBLIC_KEY: '' });
  assert.equal(partial.status, 0);
  assert.match(partial.stderr, /disabled.*CORPTIE_UPDATE_PUBLIC_KEY/);
  const disabled = info();
  assert.equal(disabled.SUPublicEDKey, undefined);
  assert.equal(disabled.SUEnableAutomaticChecks, undefined);
  assert.equal(disabled.SUVerifyUpdateBeforeExtraction, undefined);
  const missing = invoke(['configure', app], { CORPTIE_UPDATE_FEED_URL: '', CORPTIE_UPDATE_PUBLIC_KEY: '' });
  assert.match(missing.stderr, /disabled.*CORPTIE_UPDATE_FEED_URL.*CORPTIE_UPDATE_PUBLIC_KEY/);
  assert.equal(info().SUFeedURL, undefined);
});

test('archive rejects missing signing inputs and an in-bundle seed before calling the signer', {
  skip: process.platform !== 'darwin',
}, t => {
  const { root, app, invoke } = fixture(t);
  const args = ['archive', app, path.join(root, 'release')];
  const settings = { CORPTIE_UPDATE_DOWNLOAD_BASE_URL: base };
  assert.match(invoke(args, settings).stderr, /CORPTIE_UPDATE_PRIVATE_KEY_FILE/);
  assert.match(invoke(args, {
    ...settings, CORPTIE_UPDATE_PRIVATE_KEY_FILE: path.join(app, 'Contents/Info.plist'),
  }).stderr, /outside the app/);
});

const signer = fileURLToPath(new URL('../../apps/macos/.build/artifacts/sparkle/Sparkle/bin/sign_update', import.meta.url));
test('local Sparkle archive and public-only verification with a disposable key', {
  skip: process.platform !== 'darwin' || !existsSync(signer) ? 'requires macOS and the SwiftPM Sparkle artifact' : false,
}, t => {
  const { root, app, seed, invoke } = fixture(t);
  const key = path.join(root, 'seed');
  const output = path.join(root, 'release');
  const settings = { CORPTIE_UPDATE_DOWNLOAD_BASE_URL: base };
  const archive = () => invoke(['archive', app, output], {
    ...settings, CORPTIE_UPDATE_PRIVATE_KEY_FILE: key, CORPTIE_SPARKLE_SIGN_UPDATE: signer,
  });
  const verify = () => invoke(['verify', output, '1.2.3', '42'], settings);
  writeFileSync(key, testKeys().seed, { mode: 0o600 });
  assert.match(archive().stderr, /does not match/);
  assert.equal(existsSync(output), false);
  writeFileSync(key, seed);
  const signed = archive();
  rmSync(key);
  assert.equal(signed.status, 0, signed.stderr);
  const checked = verify();
  assert.equal(checked.status, 0, checked.stderr);
  const zip = path.join(output, 'Corptie-1.2.3-42.zip');
  const bytes = readFileSync(zip);
  bytes[0] ^= 1;
  writeFileSync(zip, bytes);
  assert.match(verify().stderr, /signature/);
});
