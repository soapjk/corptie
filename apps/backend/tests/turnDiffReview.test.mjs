import { readMergeText } from "../src/runtime/untrackedMergeDecision.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";
import { createWindowsComparison, safeTurnFileChanges, turnDiffFor, writeTurnPatch, prepareExternalDiff, createDiffToolLauncher } from "../src/application/turnDiffReview.mjs";

test("turn changes retain normalized paths and reject directory escape", () => {
  const items = [{ type: "fileChange", fileChanges: [
    { path: "/workspace/src/a.mjs", kind: { type: "add" }, diff: "one\ntwo\n" },
    { path: "src\\b.mjs", kind: "delete", diff: "old\n" }
  ] }];
  const changes = safeTurnFileChanges(items, "/workspace");
  assert.deepEqual(changes.map(({ path, kind }) => ({ path, kind })), [
    { path: "src/a.mjs", kind: "add" }, { path: "src/b.mjs", kind: "delete" }
  ]);
  const diff = turnDiffFor(items, changes);
  assert.match(diff, /@@ -0,0 \+1,2 @@\n\+one\n\+two/);
  assert.match(diff, /@@ -1,1 \+0,0 @@\n-old/);
  for (const path of ["../outside", "/workspace-other/file", "/workspace", ".", ""]) {
    assert.throws(() => safeTurnFileChanges([{ type: "fileChange", fileChanges: [{ path }] }], "/workspace"), /Unsafe/);
  }
  assert.throws(() => safeTurnFileChanges([], "/workspace"), /no recorded file changes/);
  assert.equal(turnDiffFor([{ turnDiff: "first" }, { turnDiff: "last" }, { turnDiff: " " }], changes), "last");
});

for (const currentContent of ["before\n", "after\n"]) {
  test(`review reconstructs both sides from ${currentContent.trim()} working copy`, async (t) => {
    const cwd = await mkdtemp(join(os.tmpdir(), "corptie-diff-test-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "sample.txt"), currentContent);
    const changes = [{ path: "sample.txt", kind: "update", diff: "@@ -1 +1 @@\n-before\n+after\n" }];
    const diff = turnDiffFor([], changes);
    const review = await prepareExternalDiff(cwd, "session", "turn", changes, diff);
    t.after(() => rm(review.root, { recursive: true, force: true }));
    assert.equal(await readFile(join(review.beforeDir, "sample.txt"), "utf8"), "before\n");
    assert.equal(await readFile(join(review.afterDir, "sample.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), currentContent);
    assert.equal(await readFile(review.patchPath, "utf8"), diff);
  });
}

test("patch export rejects empty diffs and keeps session identifiers in the temporary directory", async (t) => {
  await assert.rejects(writeTurnPatch("session", "turn", "  "), /usable diff/);
  const patch = await writeTurnPatch("session/child", "turn/child", "patch\n");
  t.after(() => rm(patch.root, { recursive: true, force: true }));
  assert.equal(patch.patchPath, join(patch.root, "session_child-turn_child.diff"));
  assert.equal(await readFile(patch.patchPath, "utf8"), "patch\n");
});

test("diff tool selection and launch arguments are preserved without opening applications", async () => {
  const launches = [];
  const placeholders = [];
  let installed = true;
  const launch = createDiffToolLauncher({
    executableExists: () => installed,
    applicationExists: () => installed,
    launch: (...args) => launches.push(args),
    ensurePlaceholder: async (path) => placeholders.push(path)
  });
  const review = { beforeDir: "/review/Before", afterDir: "/review/After" };
  const changes = [{ path: "a.txt" }];
  assert.equal(await launch("automatic", review, changes), "vscode");
  assert.deepEqual(placeholders, ["/review/Before/a.txt", "/review/After/a.txt"]);
  assert.deepEqual(launches.at(-1)[1], ["--reuse-window", "--diff", ...placeholders]);
  installed = false;
  assert.equal(await launch("automatic", review, changes), "filemerge");
  assert.deepEqual(launches.at(-1), ["/usr/bin/opendiff", [review.beforeDir, review.afterDir]]);
  assert.equal(await launch("git-difftool", review, changes), "git-difftool");
  assert.deepEqual(launches.at(-1), ["git", ["difftool", "--no-index", "--dir-diff", "--no-prompt", review.beforeDir, review.afterDir]]);
  await assert.rejects(launch("vscode", review, changes), /not installed/);
  await assert.rejects(launch("kaleidoscope", review, changes), /not installed/);
  await assert.rejects(launch("unknown", review, changes), /Unsupported/);
});

test("empty turn review is distinguishable and collision previews only read regular local files under their target",async()=>{
  assert.throws(()=>safeTurnFileChanges([],"/work"),{code:"NO_TURN_CHANGES"});
  const dir=await mkdtemp(join(os.tmpdir(),"corptie-preview-"));
  try {
    const name="当前";
    await writeFile(join(dir,name),"目标");
    const manager={gitOutput:async()=>"6",execFile:async()=>({stdout:Buffer.from("来源")})};
    const review={source:"source",targetPath:dir};
    assert.deepEqual(await readMergeText(manager,review,name),{parent:"目标",source:"来源"});
    await assert.rejects(readMergeText(manager,review,"../file"),{code:"COLLISION_DECISION_STALE"});
    await writeFile(join(dir,name),Buffer.from([0,1,2]));
    await assert.rejects(readMergeText(manager,review,name),{code:"COLLISION_TEXT_UNAVAILABLE"});
  } finally { await rm(dir,{recursive:true,force:true}) }
});

test("Windows patch names keep both identifiers without accepting alternate streams or path segments",async t=>{
  const patch=await writeTurnPatch("session:abc","turn\\child/one","data");
  t.after(()=>rm(patch.root,{recursive:true,force:true}));
  assert.equal(patch.patchPath,join(patch.root,"session_abc-turn_child_one.diff"));
});

test("Windows comparison launches one selected pair only after a fresh authorization, without opening a real application",async()=>{
  const dir={beforeDir:"Before",afterDir:"After"};
  const env={ProgramFiles:"C:\\Program Files",LOCALAPPDATA:"C:\\Users\\demo\\AppData\\Local"};
  const launches=[];
  let verified=false;
  const launch=createWindowsComparison({env,exists:()=>true,file:async(root,path)=>root+"/"+path,
    launch:(bin,args)=>{assert.ok(verified);launches.push({bin,args});}});
  const changes=[{path:"src/file name (2).txt"}];
  const validate=()=>{verified=true;};
  for(const path of ["../file","D:\\outside","folder\\LPT1.txt","file:other","\\\\cloud\\file"])
    await assert.rejects(launch("vscode",dir,[{path}],validate),{code:"TURN_CHANGES_CHANGED"});
  await assert.rejects(launch("bad",dir,changes,validate),{code:"COMPARISON_NOT_INSTALLED"});
  await assert.rejects(launch("vscode",dir,changes,()=>{throw Error("revoked");}),/revoked/);
  await assert.rejects(launch("vscode",dir,changes),{code:"CAPABILITY_UNSUPPORTED"});
  assert.equal(launches.length,0);
  await launch("vscode",dir,changes,validate);
  assert.deepEqual(launches[0],{bin:env.LOCALAPPDATA+"\\Programs\\Microsoft VS Code\\Code.exe",
    args:["--reuse-window","--diff","Before/src/file name (2).txt","After/src/file name (2).txt"]});
  verified=false;
  await launch("beyond-compare",dir,changes,validate);
  assert.equal(launches[1].bin,env.ProgramFiles+"\\Beyond Compare 5\\BCompare.exe");
  assert.equal(launches[1].args.length,2);
  await assert.rejects(createWindowsComparison({env,exists:()=>false})("vscode",dir,changes,validate),
    {code:"COMPARISON_NOT_INSTALLED"});
});

test("comparison placeholders preserve existing files and cannot follow a changed link",async t=>{
  const {mkdir,symlink}=await import("node:fs/promises");
  const root=await mkdtemp(join(os.tmpdir(),"comparison-pair-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const beforeDir=join(root,"old"),afterDir=join(root,"new");
  await Promise.all([mkdir(beforeDir),mkdir(afterDir)]);
  await writeFile(join(beforeDir,"original"),"kept");
  let calls=0;
  const run=createWindowsComparison({env:{ProgramFiles:"C:/Apps"},exists:()=>true,launch:()=>{calls++;}});
  await run("beyond-compare",{beforeDir,afterDir},[{path:"original"}],()=>{});
  assert.equal(await readFile(join(beforeDir,"original"),"utf8"),"kept");
  assert.equal(await readFile(join(afterDir,"original"),"utf8"),"");
  await symlink(join(beforeDir,"original"),join(afterDir,"linked"));
  await assert.rejects(run("vscode",{beforeDir,afterDir},[{path:"linked"}],()=>{}),{code:"TURN_CHANGES_CHANGED"});
  assert.equal(calls,1);
});
