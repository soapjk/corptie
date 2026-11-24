export function isWorkspaceOutcomeUnknown(error) {
 // `committed` is the durable fact that a write landed even though its response
 // was lost; callers must neither replay nor clean up after it.
 return error?.outcome==='unknown'||error?.committed===true||['START_EFFECT_OUTCOME_UNKNOWN','WORKSPACE_EFFECT_OUTCOME_UNKNOWN','ETIMEDOUT','ECONNRESET','ABORT_ERR'].includes(error?.code);
}
export function workspaceOutcomeUnknown(message,cause=null) {
 return Object.assign(new Error(message,{cause}),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});
}
