export function isWorkspaceOutcomeUnknown(error) {
 return error?.outcome==='unknown'||['STORE_WRITE_OUTCOME_UNKNOWN','START_EFFECT_OUTCOME_UNKNOWN','WORKSPACE_EFFECT_OUTCOME_UNKNOWN','ETIMEDOUT','ECONNRESET','ABORT_ERR'].includes(error?.code);
}
export function workspaceOutcomeUnknown(message,cause=null) {
 return Object.assign(new Error(message,{cause}),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});
}
