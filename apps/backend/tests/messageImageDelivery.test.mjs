import {messageResourceTestStore} from "./helpers/messageResourceTestStore.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readDeliveredMessageImage } from '../src/application/messageImageDelivery.mjs';
import { messageImageBytes } from '../src/application/messageImageBytes.mjs';
import { callArtifactDynamicTool } from '../src/application/artifactDynamicTools.mjs';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const hash = createHash('sha256').update(PNG).digest('hex');
async function fixture(t,destination) {
  const persistence=await messageResourceTestStore(t);
  persistence.setItem('reply',{type:'agentMessage',text:`![Screenshot](${destination})`,createdAt:'2026-11-13T06:00:00Z'});
  persistence.setItem('inspection',{type:'imageView',images:[{managedPath:'owned.png'}]});
  const calls=[];
  return {...persistence,calls,input:{store:persistence.store,reference:{sessionId:'session:one'},itemId:'reply',destination,
    artifacts:{readMessageImage:async input=>{calls.push(input);return {data:PNG};}},
    readImage:async path=>{calls.push(path);return {data:PNG};}}};
}

test('explicit authored Artifact delivery preserves immutable version and hash', async t => {
  const f = await fixture(t,`artifact:picture?version=2&hash=${hash}`);
  assert.deepEqual((await readDeliveredMessageImage(f.input)).data, PNG);
  assert.equal(f.calls[0].version, 2); assert.equal(f.calls[0].contentHash, hash);
  assert.equal(f.calls[0].artifactId, 'artifact:picture');
  assert.equal(f.calls[0].sessionId, 'session:one');
});

test('authored reference stays bound to its exact fixed version on delivered image reads', async t => {
  const link = `artifact:picture?version=2&hash=${hash}&referenceId=artifact_reference:png`;
  const f = await fixture(t, link);
  await readDeliveredMessageImage(f.input);
  assert.equal(f.calls[0].referenceId, 'artifact_reference:png');
  assert.equal(f.calls[0].contentHash, hash);
  for (const invalid of [link + '&referenceId=artifact_reference:other', 'artifact:picture?referenceId=artifact_reference:png',
    link.replace('artifact_reference:png', '')]) {
    await assert.rejects(readDeliveredMessageImage((await fixture(t, invalid)).input), { code: 'MESSAGE_IMAGE_UNAVAILABLE' });
  }
});

test('fixed PNG rejects a mismatched logical owner before I/O and a changed link after I/O', async t => {
  const f = await fixture(t, `artifact:picture?version=2&hash=${hash}`);
  const reference = { logicalSessionId: f.logicalSessionId };
  const denied = { code: 'MESSAGE_IMAGE_UNAVAILABLE' };
  for (const stale of [{ sessionId: f.sessionId, logicalSessionId: 'logical:other' },
    { ...reference, bindingId: 'retired' }, { ...reference, routingVersion: -1 }]) {
    await assert.rejects(readDeliveredMessageImage({ ...f.input, reference: stale }), denied);
  }
  assert.equal(f.calls.length, 0);
  const image = await readDeliveredMessageImage({ ...f.input, reference });
  assert.equal(createHash('sha256').update(image.data).digest('hex'), hash);
  assert.equal(f.calls[0].sessionId, f.sessionId);
  const artifacts = { async readMessageImage(input) {
    assert.equal(input.contentHash, hash);
    assert.equal(input.version, 2);
    f.setItem('reply', { type: 'agentMessage', text: `![Screenshot](artifact:picture?version=3&hash=${hash})` });
    return { data: PNG };
  } };
  await assert.rejects(readDeliveredMessageImage({ ...f.input, reference, artifacts }), denied);
});

test('legacy Artifact references use reply timestamp; unknown or partial version selectors fail', async t => {
  const f = await fixture(t,'artifact:picture'); await readDeliveredMessageImage(f.input);
  assert.equal(f.calls[0].version, null);
  assert.equal(f.calls[0].messageCreatedAt, '2026-11-13T06:00:00Z');
  for (const link of ['artifact:picture?version=2', 'artifact:picture?version=2&hash=bad',
    `artifact:picture?version=2&version=3&hash=${hash}`, 'artifact:picture#fragment', 'artifact://host/file']) {
    await assert.rejects(readDeliveredMessageImage((await fixture(t,link)).input));
  }
});

test('tool images require explicit reply association and stay within the same Session', async t => {
  const f = await fixture(t,'corptie-image:inspection');
  await readDeliveredMessageImage(f.input); assert.deepEqual(f.calls, ['owned.png']);
  f.setItem('reply',{type:'agentMessage',text:'I attached it'});
  await assert.rejects(readDeliveredMessageImage(f.input));
  f.setItem('reply',{type:'agentMessage',text:'```\n![x](corptie-image:inspection)\n```'});
  await assert.rejects(readDeliveredMessageImage(f.input));
  f.setItem('reply',{type:'agentMessage',text:'![x](corptie-image:inspection)'});
  await assert.rejects(readDeliveredMessageImage({ ...f.input, reference: { sessionId: 'session:other' } }));
  f.setItem('inspection',{type:'imageView',images:[{managedPath:'owned.png'},{managedPath:'ambiguous.png'}]});
  await assert.rejects(readDeliveredMessageImage(f.input));
});

test('screenshot SVG wrapper becomes raster bytes; active or external SVG is never rendered', () => {
  const wrapper = `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"><image width="1" height="1" href="data:image/png;base64,${PNG.toString('base64')}"/></svg>`;
  const image = messageImageBytes(Buffer.from(wrapper), 'image/svg+xml');
  assert.deepEqual(image.data, PNG); assert.equal(image.mimeType, 'image/png');
  assert.equal(image.pixelWidth, 1);
  for (const svg of [wrapper.replace('<image', '<script/> <image'), wrapper.replace('data:image/png;base64,', 'https://host/'),
    '<!DOCTYPE svg><svg/>', '<svg><foreignObject/></svg>']) {
    assert.throws(() => messageImageBytes(Buffer.from(svg), 'image/svg+xml'));
  }
  assert.throws(() => messageImageBytes(Buffer.from('<html/>'), 'image/png'));
});

test('all Providers use the shared Artifact tool to preserve binary image bytes', async () => {
  const captures = [];
  const service = { create: async (context, input) => { captures.push([context, input]); return { artifactId: 'artifact:one' }; } };
  for (const provider of ['codex-app-server', 'claude-sdk', 'openclacky', 'antigravity']) {
    await callArtifactDynamicTool(service, { metadata: { provider }, tool: 'corptie_artifact_create', arguments: {
      title: 'Screenshot', source: { type: 'image', base64: PNG.toString('base64') }, mime_type: 'image/png' } });
  }
  assert.equal(captures.length, 4);
  for (const [,input] of captures) assert.deepEqual(input.content, PNG);
  await assert.rejects(callArtifactDynamicTool(service, { tool: 'corptie_artifact_create', arguments: {
    title: 'Bad', source: { type: 'image', base64: '!!!!' }, mime_type: 'image/png' } }));
});

test('revoking an authored image while host I/O is pending rejects the returned bytes',async t=>{
  const f=await fixture(t,'corptie-image:inspection');
  f.input.readImage=async()=>{f.setItem('reply',{type:'agentMessage',text:'Reference removed'});return {data:PNG};};
  await assert.rejects(readDeliveredMessageImage(f.input),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
});

test('changing the exact image source during host I/O cannot reuse its old authority',async t=>{
  const f=await fixture(t,'corptie-image:inspection');
  f.input.readImage=async()=>{f.setItem('inspection',{type:'imageView',images:[{managedPath:'replacement.png'}]});return {data:PNG};};
  await assert.rejects(readDeliveredMessageImage(f.input),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
});
