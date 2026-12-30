import { messageResourcePath } from "../src/application/messageResourcePath.mjs";
import {messageResourceTestStore} from "./helpers/messageResourceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMessageResource, messageResourceLinks, linkedArtifactVersions } from "../src/application/messageResources.mjs";

test("explicit references only, no arbitrary text substring", () => {
  assert.deepEqual(messageResourceLinks("/tmp/a.png [chart](</tmp/b c.png>) ![chart](/tmp/d.png)"), ["/tmp/b c.png", "/tmp/d.png"]);
});

test("collects distinct fixed deliverables even after a large run of other links", () => {
  const hash = "a".repeat(64);
  const link = `[report](artifact:example?version=3&hash=${hash})`;
  const text = [
    ...Array.from({ length: 70 }, (_, i) => `[other](file${i}.txt)`),
    link, link, "~~~", "[sample](artifact:sample)", "~~~",
    "[bad](artifact:example?version=4)", "[old](artifact:old)"
  ].join("\n");
  assert.deepEqual(linkedArtifactVersions(text), [
    { artifactId: "artifact:example", version: 3, contentHash: hash },
    { artifactId: "artifact:old", version: null, contentHash: null }
  ]);
});

test("Session resource read enforces reference, roots, type, symlinks and size", async t => {
  const root = await mkdtemp(join(tmpdir(), "corptie-resource-test-"));
  const fixture=await messageResourceTestStore(t,{directory:root});
  try {
    const directory = join(root, "tmp");
    await mkdir(directory);
    const file = join(directory, "chart.png");
    const outside = join(root, "secret.json");
    const escape = join(directory, "escape.json");
    const hidden = join(directory, ".secret.json");
    const executable = join(directory, "payload.html");
    await Promise.all([writeFile(file, "image"), writeFile(outside, "secret"), writeFile(hidden, "secret"), writeFile(executable, "<script/>"), symlink(outside, escape)]);
    const setText=text=>fixture.setItem('message',{type:'agentMessage',text});
    setText(`[image](<${file}>)`);
    const input = { environmentRoot: root, reference: { sessionId: "session:one", logicalSessionId: "logical:one" }, itemId: "message",store:fixture.store };
    assert.equal((await readMessageResource({ ...input, path: file })).data.toString(), "image");
    await assert.rejects(readMessageResource({ ...input, reference: { logicalSessionId: "logical:two" }, path: file }));
    setText(file);
    await assert.rejects(readMessageResource({ ...input, path: file }));
    for (const path of [outside, escape, hidden, executable, join(directory, "missing.png")]) {
      setText(`[file](<${path}>)`);
      await assert.rejects(readMessageResource({ ...input, path }), { code: "MESSAGE_RESOURCE_UNAVAILABLE" });
    }
    const large = join(directory, "large.txt");
    await writeFile(large, Buffer.alloc(20 * 1024 * 1024 + 1));
    setText(`[file](<${large}>)`);
    await assert.rejects(readMessageResource({ ...input, path: large }));
  } finally { await fixture.close(); await rm(root, { recursive: true, force: true }); }
});

test('legacy file bytes are withheld if their message reference changes before the final snapshot',async t=>{
 const f=await messageResourceTestStore(t);
 await mkdir(join(f.directory,'tmp'));
 const path=join(f.directory,'tmp','file.txt');await writeFile(path,'visible only while linked');
 f.setItem('message',{type:'agentMessage',text:`[file](${path})`});
 const store={readMessageFileAuthority:async(...args)=>{
  if(args[3])f.setItem('message',{type:'agentMessage',text:'Link removed'});
  return f.store.readMessageFileAuthority(...args);
 }};
 await assert.rejects(readMessageResource({store,environmentRoot:f.directory,reference:{sessionId:f.sessionId},itemId:'message',path}),{code:'MESSAGE_RESOURCE_UNAVAILABLE'});
});

test("Windows message paths require explicit local drives and reject shares, streams and device names", () => {
  const parse = value => messageResourcePath(value,"C:\\work",true);
  const destination = "D:/项目/数据%20目录/"+"long/".repeat(70)+"a.txt";
  const expected = decodeURIComponent(destination).replaceAll("/","\\");
  assert.equal(parse(destination),expected);
  assert.equal(parse("file:///"+destination),expected);
  assert.equal(parse("日志%20草稿.md"),"C:\\work\\日志 草稿.md");
  assert.equal(parse("D:\\资料\\note.txt"),"D:\\资料\\note.txt");
  for (const invalid of ["C:foo","/temp/foo","//server/share/file","file://host/share/a.md","\\\\?\\C:\\a.md",
    "file:///C:/AUX.md","C:/CON .txt","C:/dir%3astream/a.md","C:/bad%00/a.md","C:/../a.md","C:/bad./a.md",
    "C:/LPT1.txt","C:/file.txt:s","https://host/file","C:/bad%XX","C:/"+"x".repeat(4096)]) assert.equal(parse(invalid),null,invalid);
  assert.equal(messageResourcePath("C:/file.md","/tmp",false),null);
});
