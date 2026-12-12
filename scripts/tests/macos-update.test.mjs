import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appcast, clientConfiguration, httpsURL, keyMatches, publicKey, verifyRelease } from '../macos-update.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const packaging = readFileSync(join(root, 'scripts/package-macos-installer.sh'), 'utf8');
const publishing = readFileSync(join(root, 'scripts/publish-macos-update.sh'), 'utf8');
const signTool = join(root, 'apps/macos/.build/artifacts/sparkle/Sparkle/bin/sign_update');
const mac = { skip: process.platform !== 'darwin' };
const feed = 'https://updates.example.invalid/appcast.xml';
const downloadBase = 'https://updates.example.invalid/download/v1.2.3';

function fixtureKeys() {
  const pair = generateKeyPairSync('ed25519');
  return {
    seed: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64'),
    pub: pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
}

test('update channel rejects insecure or credential-bearing URLs', () => {
  for (const value of ['http://example.com', 'https://user:pass@example.com', 'file:///tmp/feed',
    'https:example.com', 'https:///feed', 'https://@example.com', 'https://example.com/#token',
    'https://example.com/ bad', 'https://example.com/%xy']) assert.throws(() => httpsURL(value));
  assert.equal(httpsURL(feed), feed);
});

test('no defaults, partial inputs and invalid verification keys are distinguished', () => {
  const { pub } = fixtureKeys();
  assert.equal(clientConfiguration({}), null);
  assert.throws(() => clientConfiguration({}, true), /Set both/);
  assert.throws(() => clientConfiguration({ CORPTIE_UPDATE_FEED_URL: feed }), /PUBLIC_KEY/);
  assert.throws(() => clientConfiguration({ CORPTIE_UPDATE_PUBLIC_KEY: pub }), /FEED_URL/);
  for (const invalid of ['bad', pub.slice(0, -1), pub + '\n', Buffer.alloc(32).toString('base64'),
    Buffer.alloc(31).toString('base64'), Buffer.alloc(32, 255).toString('base64'),
    Buffer.from([1, ...Buffer.alloc(31)]).toString('base64')]) {
    assert.throws(() => publicKey(invalid), /Ed25519/);
  }
});

test('archive signing key must match embedded public key', () => {
  const { seed, pub } = fixtureKeys();
  keyMatches(seed, pub);
  assert.throws(() => keyMatches(Buffer.alloc(32).toString('base64'), pub), /does not match/);
  assert.throws(() => keyMatches(seed + '!', pub), /seed file/);
});

test('feed preserves signed length and escapes release notes', () => {
  const result = appcast({ version: '1.2.3', build: '42', url: 'https://example.com/app.zip?a=1&b=2', signature: Buffer.alloc(64).toString('base64'), length: 123, notes: '<script>hello & bye</script>' });
  assert.match(result, /length="123"/);
  assert.match(result, /<sparkle:version>42<\/sparkle:version>/);
  assert.match(result, /&lt;script&gt;hello &amp; bye/);
  assert.match(result, /a=1&amp;b=2/);
});

// Exercise the shipped plist template, preflight and archive gate, without
// invoking production builds, signing identities, installers or publication.
function packageFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'corptie-update-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const app = join(directory, 'Corptie.app');
  const plist = join(app, 'Contents/Info.plist');
  mkdirSync(join(app, 'Contents'), { recursive: true });
  const steps = [
    packaging.match(/^node .*macos-update\.mjs" preflight .*$/m)?.[0],
    packaging.match(/^cat > .*Info\.plist" <<PLIST[\s\S]*?^node .*macos-update\.mjs" configure .*$/m)?.[0],
    packaging.match(/^if .*--signed-update.*; then\n  node .*macos-update\.mjs" archive .*\nfi$/m)?.[0],
  ];
  assert.ok(steps.every(Boolean));
  const env = {
    PATH: process.env.PATH, HOME: directory, TMPDIR: directory, ROOT: root,
    APP_VERSION: '1.2.3', APP_BUILD_NUMBER: '42', APP_DIR: app, ARCHIVE_DIR: directory,
  };
  return {
    directory, app, plist,
    run: (options = {}, ...args) => spawnSync('/bin/bash', ['-euc', steps.join('\n'), 'package', ...args],
      { env: { ...env, ...options }, encoding: 'utf8' }),
    read: () => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist])),
  };
}

test('ordinary bundle warns without configuration and accepts just the two public inputs', mac, t => {
  const fixture = packageFixture(t);
  const missing = fixture.run();
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stderr, /Warning: .*cannot check for updates/);
  assert.equal(fixture.read().SUFeedURL, undefined);
  assert.equal(fixture.read().SUPublicEDKey, undefined);

  const { pub } = fixtureKeys();
  const client = { CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: pub };
  const result = fixture.run(client);
  assert.equal(result.status, 0, result.stderr);
  const info = fixture.read();
  assert.equal(info.SUFeedURL, feed);
  assert.equal(info.SUPublicEDKey, pub);
  assert.equal(info.SUVerifyUpdateBeforeExtraction, true);
  assert.equal(info.SUEnableAutomaticChecks, true);
  assert.equal(info.SUAutomaticallyUpdate, undefined);
  assert.equal(existsSync(join(fixture.directory, 'appcast.xml')), false);
  assert.equal(existsSync(join(fixture.directory, 'Corptie-1.2.3-42.zip')), false);
  assert.notEqual(fixture.run(client, '--signed-update').status, 0);
});

test('invalid configuration stops packaging before signing or modifying the staged app', mac, t => {
  const fixture = packageFixture(t);
  const { pub } = fixtureKeys();
  for (const options of [
    { CORPTIE_UPDATE_FEED_URL: feed }, { CORPTIE_UPDATE_PUBLIC_KEY: pub },
    { CORPTIE_UPDATE_FEED_URL: 'http://example.com', CORPTIE_UPDATE_PUBLIC_KEY: pub },
    { CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: 'bad' },
  ]) {
    assert.notEqual(fixture.run(options).status, 0);
    assert.equal(existsSync(fixture.plist), false);
  }
  assert.notEqual(fixture.run({}, '--signed-update').status, 0);
  assert.notEqual(fixture.run({}, '--signed-updte').status, 0);
  assert.ok(packaging.indexOf('macos-update.mjs" preflight') < packaging.indexOf('corptie_resolve_macos_signing_identity'));
});

test('a development bundle cannot subscribe even with a complete configuration', mac, t => {
  const fixture = packageFixture(t);
  assert.equal(fixture.run().status, 0);
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', 'com.corptie.mac.development', fixture.plist]);
  const result = spawnSync(process.execPath, [join(root, 'scripts/macos-update.mjs'), 'configure', fixture.app], {
    env: { CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: fixtureKeys().pub }, encoding: 'utf8'
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /production Corptie bundle/);
  assert.equal(fixture.read().SUFeedURL, undefined);
});

test('real Sparkle signer and public-only prepublish verification reject mismatches, tampering and missing files',
  { skip: mac.skip || (!existsSync(signTool) && 'Build apps/macos first for sign_update') }, t => {
    const fixture = packageFixture(t);
    const { seed, pub } = fixtureKeys();
    const keyFile = join(fixture.directory, 'fixture.key');
    writeFileSync(keyFile, seed, { mode: 0o600 });
    const inputs = {
      CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: pub,
      CORPTIE_UPDATE_DOWNLOAD_BASE_URL: downloadBase, CORPTIE_UPDATE_RELEASE_NOTES: 'A < B & C',
    };
    const options = { ...inputs, CORPTIE_UPDATE_PRIVATE_KEY_FILE: keyFile, CORPTIE_SPARKLE_SIGN_UPDATE: signTool };
    const mismatch = fixture.run({ ...options, CORPTIE_UPDATE_PUBLIC_KEY: fixtureKeys().pub }, '--signed-update');
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /does not match/);
    const result = fixture.run(options, '--signed-update');
    assert.equal(result.status, 0, result.stderr);
    rmSync(keyFile);
    const validate = () => verifyRelease(fixture.directory, '1.2.3', '42', inputs);
    validate();
    const manifest = join(fixture.directory, 'appcast.xml');
    const archive = join(fixture.directory, 'Corptie-1.2.3-42.zip');
    const original = readFileSync(manifest, 'utf8');
    writeFileSync(manifest, original.replace('1.2.3', '1.2.4'));
    assert.throws(validate, /manifest/);
    writeFileSync(manifest, original);
    const bytes = readFileSync(archive);
    bytes[0] ^= 1;
    writeFileSync(archive, bytes);
    assert.throws(validate, /ZIP signature/);
    rmSync(archive);
    assert.throws(validate, /ENOENT/);
    rmSync(manifest);
    assert.throws(validate, /appcast.xml/);
  });

test('release entry point requires advancing versions and verified assets before promoting a draft', () => {
  const code = publishing.match(/node - .*<<'JS'\n([\s\S]*?)\nJS\n/)[1];
  const compare = version => spawnSync(process.execPath, ['-', 'v1.2.3', version], { input: code }).status;
  assert.equal(compare('v1.2.4'), 0);
  assert.notEqual(compare('v1.2.3'), 0);
  assert.notEqual(compare('v1.2.2'), 0);
  assert.match(publishing, /"\$next_build" -gt "\$previous_build"/);
  assert.match(publishing, /package-macos-installer\.sh --signed-update\nnode scripts\/macos-update\.mjs verify/);
  assert.match(publishing, /macos-update\.mjs verify[\s\S]*gh release create[\s\S]*Incomplete draft asset[\s\S]*gh release edit/);
});
