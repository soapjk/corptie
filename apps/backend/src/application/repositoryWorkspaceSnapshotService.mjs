import { measureStartup } from "../utils/startupTiming.mjs";
import { execFile as callback } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withWorktreeOperationLock } from "../runtime/worktreeOperationLock.mjs";

const execFile = promisify(callback);
const failure = code => Object.assign(new Error(code), { code, statusCode:409, retryable:true });
const identity = { GIT_AUTHOR_NAME:"Corptie", GIT_AUTHOR_EMAIL:"snapshot@corptie.local",
  GIT_COMMITTER_NAME:"Corptie", GIT_COMMITTER_EMAIL:"snapshot@corptie.local" };

export function workspaceSnapshotRef(operationId) {
  if (typeof operationId !== "string" || !operationId) throw failure("SNAPSHOT_OPERATION_REQUIRED");
  return `refs/corptie/workspace-snapshots/${Buffer.from(operationId).toString("hex").match(/.{1,200}/g).join("/")}`;
}

export class RepositoryWorkspaceSnapshotService {
  constructor({ git = null } = {}) { this.execGit = git; }
  async git(path, args, env = {}) {
    if (this.execGit) return this.execGit(path,args,env);
    return (await execFile("git",["-C",path,...args],{encoding:"utf8",maxBuffer:16*1024*1024,
      timeout:120000,env:{...process.env,GIT_OPTIONAL_LOCKS:"0",...env}})).stdout;
  }
  // Called only after explicit resource retirement. Never age-based GC: live
  // delivery baselines and interrupted integrations retain their pinned refs.
  async releaseParentWorkspaceSnapshot({ path, operationId, base, isReferenced = async () => true }) {
    const ref = workspaceSnapshotRef(operationId);
    if (base?.kind !== "parent_workspace_snapshot" || base.snapshotRef !== ref) return { released: false };
    return withWorktreeOperationLock(path, async () => {
      if (await isReferenced(base.baseCommitOid)) return { released: false, retained: "referenced" };
      const current = (await this.git(path, ["rev-parse", "--verify", "--quiet", ref]).catch(error => {
        if ([1,128].includes(error.code)) return ""; throw error;
      })).trim();
      if (!current) return { released: false };
      if (current !== base.baseCommitOid) throw failure("SNAPSHOT_REF_CHANGED");
      const message = (await this.git(path, ["show", "-s", "--format=%B", current])).trim();
      if (!message.startsWith("Corptie parent workspace snapshot\n")) throw failure("SNAPSHOT_REF_CHANGED");
      await this.git(path, ["update-ref", "-d", ref, current]);
      return { released: true };
    });
  }
  async #snapshotBase(path, head, tree, message) {
    const headTree = (await this.git(path,["rev-parse",`${head}^{tree}`])).trim();
    if (tree === headTree) return {version:1,kind:"parent",baseCommitOid:head,baseTreeOid:tree};
    const oid = (await this.git(path,["-c","commit.gpgsign=false","commit-tree",tree,"-p",head,"-m",message],identity)).trim();
    return {version:2,kind:"parent_workspace_snapshot",parentHeadOid:head,baseCommitOid:oid,
      baseTreeOid:tree,capturedAt:new Date().toISOString(),captureMode:"working_tree"};
  }

  async createChildWorktree(path, branch, target) {
    const directory = await mkdtemp(join(tmpdir(),"corptie-workspace-snapshot-"));
    try {
      const head = (await this.git(path,["rev-parse","HEAD"])).trim();
      const index = (await this.git(path,["rev-parse","--path-format=absolute","--git-path","index"])).trim();
      const env = {GIT_INDEX_FILE:join(directory,"index")};
      // Seed from the actual index so staged additions remain tracked, even if ignored.
      await copyFile(index,env.GIT_INDEX_FILE).catch(error => { if (error.code !== "ENOENT") throw error; });
      await this.git(path,["add","--all","--","."],env);
      const tree = (await this.git(path,["write-tree"],env)).trim();
      const base = await this.#snapshotBase(path,head,tree,"Corptie parent workspace snapshot");
      await this.git(path,["worktree","add","-b",branch,target,base.baseCommitOid]);
      return base;
    } finally { await rm(directory,{recursive:true,force:true}); }
  }

  async captureParentWorkspace({path, operationId, bindingContext = null, startupTiming = null, validate = async()=>{}}) {
    return measureStartup(startupTiming,"snapshot.wait-and-capture",()=>withWorktreeOperationLock(path, async()=>{
      await validate();
      const ref = workspaceSnapshotRef(operationId);
      const existing = await this.git(path,["rev-parse","--verify","--quiet",ref]).catch(error=>{
        if ([1,128].includes(error.code)) return "";
        throw error;
      });
      if (existing.trim()) {
        const oid=existing.trim();
        const message=(await this.git(path,["show","-s","--format=%B",oid])).trim();
        if(message!==`Corptie parent workspace snapshot\n${JSON.stringify(bindingContext)}`) throw failure("TASK_DELIVERY_BINDING_CHANGED");
        return {version:2,kind:"parent_workspace_snapshot",snapshotRef:ref,baseCommitOid:oid,
          baseTreeOid:(await this.git(path,["rev-parse",`${oid}^{tree}`])).trim(),
          parentHeadOid:(await this.git(path,["rev-parse",`${oid}^`])).trim(),captureMode:"working_tree"};
      }
      const directory=await mkdtemp(join(tmpdir(),"corptie-workspace-snapshot-"));
      try {
        const indexPath=(await this.git(path,["rev-parse","--path-format=absolute","--git-path","index"])).trim();
        const indexBytes=()=>readFile(indexPath).catch(error=>{if(error.code==='ENOENT') return Buffer.alloc(0);throw error;});
        for(let attempt=0;attempt<3;attempt++) {
          const head=(await this.git(path,["rev-parse","HEAD"])).trim(), before=await indexBytes();
          const status=await this.git(path,["status","--porcelain=v2","-z","--ignore-submodules=none"]);
          if(status.split("\0").some(line=>/^[12] /.test(line) && /^S(?!\.\.\.)/.test(line.split(" ")[2]))) {
            throw failure("PARENT_SUBMODULE_DIRTY");
          }
          const trees=[];
          for(let pass=0;pass<2;pass++) {
            const env={GIT_INDEX_FILE:join(directory,`index-${attempt}-${pass}`)};
            await this.git(path,["read-tree",head],env);
            await measureStartup(startupTiming,pass===0 ? "snapshot.capture" : "snapshot.verify",()=>this.git(path,["add","--all","--","."],env));
            trees.push((await this.git(path,["write-tree"],env)).trim());
          }
          await validate();
          if(trees[0]!==trees[1] || head!==(await this.git(path,["rev-parse","HEAD"])).trim()
            || !before.equals(await indexBytes())) continue;
          const base=await this.#snapshotBase(path,head,trees[0],`Corptie parent workspace snapshot\n${JSON.stringify(bindingContext)}`);
          if(base.kind==='parent') return base;
          await this.git(path,["update-ref",ref,base.baseCommitOid,"0".repeat(base.baseCommitOid.length)]);
          return {...base,snapshotRef:ref};
        }
        throw failure("PARENT_WORKSPACE_CHANGING");
      } finally { await rm(directory,{recursive:true,force:true}); }
    }));
  }
}
