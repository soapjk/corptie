export const unknownWorkspaceCodes = Object.freeze(['START_EFFECT_OUTCOME_UNKNOWN','WORKSPACE_EFFECT_OUTCOME_UNKNOWN','ETIMEDOUT','ECONNRESET','ABORT_ERR']);

export function isWorkspaceOutcomeUnknown(error) {
 // `committed` is the durable fact that a write landed even though its response
 // was lost; callers must neither replay nor clean up after it.
 return error?.outcome==='unknown'||error?.committed===true||unknownWorkspaceCodes.includes(error?.code);
}
export function workspaceOutcomeUnknown(message,cause=null) {
 return Object.assign(new Error(message,{cause}),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});
}

// These managed forms change only the current index, HEAD and checked-out ref.
// Commands such as update-ref, branch, worktree and multi-ref rebase stay exclusive.
export function usesCurrentGitBranch(args) {
  if (args[0] === "rebase") return args.length === 4 && args[1] === "--no-update-refs"
    && args[2] === "--autostash" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(args[3]);
  return ["add","commit","merge"].includes(args[0]);
}
