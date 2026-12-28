import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appcast, clientConfiguration, httpsURL, keyMatches, publicKey, releaseMetadata,
  updateConfiguration, verifyRelease, verifySignedUpdate,
} from '../macos-update.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const packager = join(root, 'scripts/package-macos-installer.sh');
const script = join(root, 'scripts/macos-update.mjs');
const packaging = readFileSync(packager, 'utf8');
const publishing = readFileSync(join(root, 'scripts/publish-macos-update.sh'), 'utf8');
const signTool = join(root, 'apps/macos/.build/artifacts/sparkle/Sparkle/bin/sign_update');
const mac = { skip: process.platform !== 'darwin' };
const feed = 'https://updates.example.invalid/appcast.xml';
const downloadBase = 'https://updates.example.invalid/download/v1.2.3';

function fixtureKeys() {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKey: pair.privateKey,
    seed: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64'),
    pub: pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
}

test('update channel rejects insecure or credential-bearing URLs', () => {
  for (const value of ['http://example.com', 'https://user:pass@example.com', 'file:///tmp/feed',
    'https:example.com', 'https:///feed', 'https://@example.com', 'https://example.com/#token',
    'https://bad host', 'https://example.com:0/feed', 'https://example.com:65536/feed',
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

test('ordinary configuration consumes only public settings and identifies missing values', () => {
  const { pub } = fixtureKeys();
  const feedInput = { CORPTIE_UPDATE_FEED_URL: feed };
  const key = { CORPTIE_UPDATE_PUBLIC_KEY: pub };
  assert.deepEqual(updateConfiguration({
    ...feedInput, ...key,
    get CORPTIE_UPDATE_PRIVATE_KEY_FILE() { assert.fail('accessed the signing seed'); },
    get CORPTIE_SPARKLE_SIGN_UPDATE() { assert.fail('accessed the signing tool'); },
    get CORPTIE_UPDATE_DOWNLOAD_BASE_URL() { assert.fail('accessed the release URL'); },
  }), { feedURL: feed, publicEDKey: pub, missing: [] });
  assert.deepEqual(updateConfiguration({}).missing, ['CORPTIE_UPDATE_FEED_URL', 'CORPTIE_UPDATE_PUBLIC_KEY']);
  assert.deepEqual(updateConfiguration(key).missing, ['CORPTIE_UPDATE_FEED_URL']);
  assert.deepEqual(updateConfiguration(feedInput).missing, ['CORPTIE_UPDATE_PUBLIC_KEY']);
  for (const value of ['not-a-key', pub + '\n', Buffer.alloc(31).toString('base64')]) {
    assert.throws(() => updateConfiguration({ ...feedInput, CORPTIE_UPDATE_PUBLIC_KEY: value }), /Ed25519/);
  }
});

test('archive signing key must match embedded public key', () => {
  const { seed, pub } = fixtureKeys();
  keyMatches(seed, pub);
  assert.throws(() => keyMatches(seed + '!', pub), /seed file/);
  assert.throws(() => keyMatches(Buffer.alloc(32).toString('base64'), pub), /does not match/);
});

test('release verification binds the entire manifest and signed bytes to the expected public settings', () => {
  const { privateKey, pub } = fixtureKeys();
  const base = downloadBase + '/';
  const env = { CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: pub, CORPTIE_UPDATE_DOWNLOAD_BASE_URL: base };
  const release = releaseMetadata('1.2.3', '42', env);
  assert.equal(release.url, base + 'Corptie-1.2.3-42.zip');
  for (const field of Object.keys(env)) {
    assert.throws(() => releaseMetadata('1.2.3', '42', { ...env, [field]: undefined }));
  }
  assert.throws(() => releaseMetadata('../x', '42', env), /version/);
  assert.throws(() => releaseMetadata('1.2.3', '42', { ...env, CORPTIE_UPDATE_DOWNLOAD_BASE_URL: base + '?q=1' }));
  const bytes = Buffer.from('fixture');
  const signature = sign(null, bytes, privateKey).toString('base64');
  const manifest = appcast({ ...release, signature, length: bytes.length });
  verifySignedUpdate(release, manifest, bytes);
  for (const invalid of [
    manifest.replace('>42<', '>43<'), manifest.replaceAll('1.2.3', '1.2.4'), manifest.replace('updates.example.invalid', 'other.example'),
    manifest.replace('length="7"', 'length="6"'), manifest.replace('</item>', '</item><item/>'),
    manifest.replace(signature, Buffer.alloc(64).toString('base64')),
  ]) assert.throws(() => verifySignedUpdate(release, invalid, bytes));
  assert.throws(() => verifySignedUpdate(release, manifest, Buffer.from('Fixture')), /signature/);
  assert.throws(() => verifySignedUpdate({ ...release, publicEDKey: fixtureKeys().pub }, manifest, bytes), /signature/);
});

test('feed preserves signed length and escapes release notes', () => {
  const result = appcast({ version: '1.2.3', build: '42', url: 'https://example.com/app.zip?a=1&b=2', signature: Buffer.alloc(64).toString('base64'), length: 123, notes: '<script>hello & bye</script>' });
  assert.match(result, /length="123"/);
  assert.match(result, /<sparkle:version>42<\/sparkle:version>/);
  assert.match(result, /&lt;script&gt;hello &amp; bye/);
  assert.match(result, /a=1&amp;b=2/);
});

const packageOptions = packaging.match(/^#![^\n]*\n[\s\S]*?(?=^PRODUCT_NAME=)/m)?.[0];
const archiveGate = packaging.match(/^if \[\[ "\$\{SIGN_UPDATE\}" == true \]\]; then[\s\S]*?^fi$/m)?.[0];

test('only an explicit release passes the private key path to the archive command', () => {
  assert.ok(packageOptions && archiveGate);
  const snippet = `${packageOptions}
    APP_DIR=/test/Corptie.app ARCHIVE_DIR=/test
    if printenv CORPTIE_UPDATE_PRIVATE_KEY_FILE >/dev/null; then exit 70; fi
    node() { [[ "$2" == archive && "$CORPTIE_UPDATE_PRIVATE_KEY_FILE" == fixture ]] && echo signed; }
    ${archiveGate}`;
  const env = {
    PATH: process.env.PATH, CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: fixtureKeys().pub,
    CORPTIE_UPDATE_DOWNLOAD_BASE_URL: downloadBase, CORPTIE_UPDATE_PRIVATE_KEY_FILE: 'fixture',
    CORPTIE_BACKEND_UPDATE_BASE_URL: downloadBase, CORPTIE_BACKEND_UPDATE_PUBLIC_KEY: fixtureKeys().pub,
  };
  const invoke = (args, settings = env) => execFileSync('/bin/bash', ['-c', snippet, packager, ...args], {
    encoding: 'utf8', env: settings, stdio: 'pipe',
  });
  assert.equal(invoke([], { PATH: process.env.PATH }), '');
  assert.equal(invoke([]), '');
  assert.equal(invoke(['--signed-update']), 'signed\n');
  assert.throws(() => invoke(['--signed-update'], { ...env, CORPTIE_UPDATE_PRIVATE_KEY_FILE: '' }));
  assert.throws(() => invoke(['--signed-update'], { ...env, CORPTIE_UPDATE_DOWNLOAD_BASE_URL: '' }));
  assert.throws(() => invoke(['--signed-update'], { ...env, CORPTIE_BACKEND_UPDATE_BASE_URL: '' }));
  assert.throws(() => invoke(['--signed-update'], { ...env, CORPTIE_BACKEND_UPDATE_PUBLIC_KEY: '' }));
  assert.throws(() => invoke(['--signed-update', 'extra']));
  assert.throws(() => invoke(['--signed-updte']));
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
    packageOptions,
    packaging.match(/^cat > .*Info\.plist" <<PLIST[\s\S]*?^node .*macos-update\.mjs" configure .*$/m)?.[0],
    archiveGate,
  ];
  assert.ok(steps.every(Boolean));
  const env = {
    PATH: process.env.PATH, HOME: directory, TMPDIR: directory,
    APP_VERSION: '1.2.3', APP_BUILD_NUMBER: '42', APP_DIR: app, ARCHIVE_DIR: directory,
  };
  return {
    directory, app, plist,
    run: (options = {}, ...args) => spawnSync('/bin/bash', ['-euc', steps.join('\n'), packager, ...args],
      { env: { ...env, ...options }, encoding: 'utf8' }),
    invoke: (args, settings = {}) => spawnSync(process.execPath, [script, ...args], {
      env: { ...env, ...settings }, encoding: 'utf8',
    }),
    read: () => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist])),
  };
}

test('ordinary bundle supports GitHub checks without Sparkle and accepts just the two public inputs', mac, t => {
  const fixture = packageFixture(t);
  const missing = fixture.run();
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stderr, /GitHub release checks with manual installation .*Sparkle disabled/);
  const manual = fixture.read();
  assert.equal(manual.CFBundleIdentifier, 'com.corptie.mac');
  assert.equal(manual.CFBundleShortVersionString, '1.2.3');
  assert.equal(manual.SUFeedURL, undefined);
  assert.equal(manual.SUPublicEDKey, undefined);
  assert.equal(manual.SUEnableAutomaticChecks, undefined);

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

test('standalone configuration removes stale settings and disables incomplete channels', mac, t => {
  const { run, app, read, invoke } = packageFixture(t);
  const client = { CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: fixtureKeys().pub };
  assert.equal(run(client).status, 0);
  for (const [missing, plistKey] of [['CORPTIE_UPDATE_PUBLIC_KEY', 'SUPublicEDKey'], ['CORPTIE_UPDATE_FEED_URL', 'SUFeedURL']]) {
    const partial = invoke(['configure', app], { ...client, [missing]: '' });
    assert.equal(partial.status, 0, partial.stderr);
    assert.match(partial.stderr, new RegExp('disabled.*' + missing));
    assert.doesNotMatch(partial.stderr, /GitHub release checks/);
    const disabled = read();
    assert.equal(disabled[plistKey], undefined);
    assert.equal(disabled.SUEnableAutomaticChecks, undefined);
    assert.equal(disabled.SUVerifyUpdateBeforeExtraction, undefined);
    assert.equal(invoke(['configure', app], client).status, 0);
  }
  const missing = invoke(['configure', app]);
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stderr, /disabled.*CORPTIE_UPDATE_FEED_URL.*CORPTIE_UPDATE_PUBLIC_KEY/);
  assert.equal(read().SUFeedURL, undefined);
  assert.equal(read().SUPublicEDKey, undefined);
});

test('archive fails before signing on missing inputs, an in-bundle seed or mismatched settings', mac, t => {
  const { run, directory, app, plist, invoke } = packageFixture(t);
  const client = { CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: fixtureKeys().pub };
  assert.equal(run(client).status, 0);
  const output = join(directory, 'release');
  const args = ['archive', app, output];
  const settings = { CORPTIE_UPDATE_DOWNLOAD_BASE_URL: downloadBase };
  assert.match(invoke(args, settings).stderr, /CORPTIE_UPDATE_PRIVATE_KEY_FILE/);
  assert.match(invoke(args, { ...settings, CORPTIE_UPDATE_PRIVATE_KEY_FILE: plist }).stderr, /outside the app/);
  assert.match(invoke(args, { ...settings, ...client, CORPTIE_UPDATE_FEED_URL: feed + '?other' }).stderr, /configuration/);
  assert.equal(existsSync(output), false);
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
  const result = fixture.invoke(['configure', fixture.app], {
    CORPTIE_UPDATE_FEED_URL: feed, CORPTIE_UPDATE_PUBLIC_KEY: fixtureKeys().pub,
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
    const options = { ...inputs, CORPTIE_UPDATE_PRIVATE_KEY_FILE: keyFile,
      CORPTIE_BACKEND_UPDATE_BASE_URL: downloadBase, CORPTIE_BACKEND_UPDATE_PUBLIC_KEY: fixtureKeys().pub };
    const mismatch = fixture.run({ ...options, CORPTIE_UPDATE_PUBLIC_KEY: fixtureKeys().pub }, '--signed-update');
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /does not match/);
    assert.equal(existsSync(join(fixture.directory, 'appcast.xml')), false);
    assert.equal(existsSync(join(fixture.directory, 'Corptie-1.2.3-42.zip')), false);
    const failed = fixture.run({ ...options, CORPTIE_SPARKLE_SIGN_UPDATE: '/usr/bin/false' }, '--signed-update');
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /sign_update failed/);
    assert.ok(!failed.stderr.includes(keyFile) && !failed.stderr.includes(seed));
    assert.equal(existsSync(join(fixture.directory, 'appcast.xml')), false);
    assert.equal(existsSync(join(fixture.directory, 'Corptie-1.2.3-42.zip')), false);
    const result = fixture.run(options, '--signed-update');
    assert.equal(result.status, 0, result.stderr);
    rmSync(keyFile);
    const validate = () => verifyRelease(fixture.directory, '1.2.3', '42', inputs);
    validate();
    const verify = () => fixture.invoke(['verify', fixture.directory, '1.2.3', '42'], inputs);
    const checked = verify();
    assert.equal(checked.status, 0, checked.stderr);
    // A feed URL change leaves the manifest and signature valid, but conflicts with the archived plist.
    assert.throws(() => verifyRelease(fixture.directory, '1.2.3', '42', {
      ...inputs, CORPTIE_UPDATE_FEED_URL: feed + '?other',
    }), /configuration/);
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
    assert.match(verify().stderr, /signature/);
    rmSync(archive);
    assert.throws(validate, /ENOENT/);
    rmSync(manifest);
    assert.throws(validate, /appcast.xml/);
  });

test('packaging finds Cargo without a login shell and respects the selected toolchain', mac, t => {
  const home = mkdtempSync(join(tmpdir(), 'corptie cargo-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const preflight = packaging.match(/^[\s\S]*?(?=^VERSION_LOCK=)/m)?.[0];
  assert.ok(preflight && !preflight.includes('swift build'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync('/bin/date', join(bin, 'date'));
  symlinkSync('/usr/bin/dirname', join(bin, 'dirname'));
  const run = env => spawnSync('/bin/bash', ['-c', preflight + '\n/bin/sh -c "command -v cargo"', packager],
    { encoding: 'utf8', env: { HOME: home, PATH: bin, ...env } });
  const missing = run({});
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Cannot run Cargo/);
  const custom = join(home, 'custom');
  for (const [dir, env] of [[join(home, '.cargo/bin'), {}], [join(custom, 'bin'), { CARGO_HOME: custom }],
    [bin, { CARGO_HOME: custom }]]) {
    mkdirSync(dir, { recursive: true });
    const cargo = join(dir, 'cargo');
    writeFileSync(cargo, '#!/bin/sh\n[ "$1" = "--version" ]\n', { mode: 0o755 });
    const result = run(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), cargo);
  }
});

test('local production embeds Linux before signing while the public publisher uses its external assets', () => {
  const production = readFileSync(join(root, 'scripts/rebuild-install-restart-production.sh'), 'utf8');
  assert.match(production, /CORPTIE_BUNDLE_LINUX_X64=1 .*package-macos-installer\.sh/);
  const branch = packaging.match(/^if \[\[ [^\n]*CORPTIE_BUNDLE_LINUX_X64.*?^fi$/ms)?.[0];
  assert.ok(branch);
  assert.ok(packaging.indexOf(branch) < packaging.indexOf('codesign "${SIGN_FLAGS'));
  for (const [bundle, signed, expected] of [['1', 'false', 'bundle'], ['1', 'true', 'stamp'], ['0', 'false', 'stamp']]) {
    const result = spawnSync('/bin/bash', ['-euc', 'node() { echo "$2 $3 $4"; }\n' + branch], {
      env: { ROOT: root, CORPTIE_BUNDLE_LINUX_X64: bundle, SIGN_UPDATE: signed, APP_VERSION: '1.2.3', BACKEND_DEST: '/staged backend' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').at(-1), expected + ' 1.2.3 /staged backend');
  }
});

test('release entry point requires advancing versions and verified assets before promoting a draft', () => {
  const code = publishing.match(/node - .*<<'JS'\n([\s\S]*?)\nJS\n/)[1];
  const compare = version => spawnSync(process.execPath, ['-', 'v1.2.3', version], { input: code }).status;
  assert.equal(compare('v1.2.4'), 0);
  assert.notEqual(compare('v1.2.3'), 0);
  assert.notEqual(compare('v1.2.2'), 0);
  assert.match(publishing, /"\$next_build" -gt "\$previous_build"/);
  assert.match(publishing, /package-macos-installer\.sh --signed-update[\s\S]*?node scripts\/macos-update\.mjs verify/);
  assert.match(publishing, /macos-update\.mjs verify[\s\S]*gh release create[\s\S]*Incomplete draft asset[\s\S]*gh release edit/);
});

test('publisher accepts exactly one regular, nonempty installer per format for the verified version', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'corptie-assets-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = publishing.match(/^assets=\([\s\S]*?^done$/m)?.[0];
  assert.ok(gate && !gate.includes('gh '));
  const commit = 'a'.repeat(40);
  const backend = 'Corptie-Backend-1.2.3-' + commit + '-linux-x64-gnu.tar.gz';
  const select = (asset = backend) => spawnSync('/bin/bash', ['-euc', gate + '\n' + 'printf "%s\\n" "${assets[@]}"'], {
    cwd, env: { version: '1.2.3', next_build: '42', backend: asset, commit }, encoding: 'utf8',
  });
  for (const file of ['Corptie-1.2.3-42.zip', 'appcast.xml', 'Corptie-Production-1.2.3-1.pkg', 'Corptie-Production-1.2.2-1.dmg']) {
    writeFileSync(join(cwd, file), 'fixture');
  }
  const group = [backend, ...['runtime', 'providers'].map(kind => backend.replace('.tar.gz', '-' + kind + '.tar.gz')), backend + '.json'];
  for (const file of group) writeFileSync(join(cwd, file), 'fixture');
  const dmg = join(cwd, 'Corptie-Production-1.2.3-1.dmg');
  assert.notEqual(select().status, 0);
  symlinkSync('Corptie-Production-1.2.2-1.dmg', dmg);
  assert.notEqual(select().status, 0);
  rmSync(dmg);
  writeFileSync(dmg, '');
  assert.notEqual(select().status, 0);
  writeFileSync(dmg, 'fixture');
  const selected = select();
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(selected.stdout.trim().split('\n').slice(4), group);
  assert.notEqual(select(backend.replace('x64', 'arm64')).status, 0);
  assert.notEqual(select(backend.replace(commit, 'b'.repeat(40))).status, 0);
  for (const file of group) {
    rmSync(join(cwd, file));
    assert.notEqual(select().status, 0);
    writeFileSync(join(cwd, file), 'fixture');
  }
  writeFileSync(join(cwd, 'Corptie-Production-1.2.3-2.dmg'), 'duplicate');
  assert.notEqual(select().status, 0);
});
