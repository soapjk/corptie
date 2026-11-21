import * as childStop from "./parentChildStopDomain.mjs";
import * as autoFollow from "./worktreeAutoFollowDomain.mjs";
import {commitScheduledWorkEvent, commitScheduledDispatch, readScheduledRunGroups} from "./scheduledSessionEventDomain.mjs";
import * as childDiscardDomain from "./childTaskDiscardDomain.mjs";
import {isMainThread} from 'node:worker_threads';
import {workSessionStartupDomainHandlers} from './workSessionStartupDomain.mjs';
import {workTaskDomainHandlers} from './workTaskDomainCommands.mjs';
import {taskCompletionDomainHandlers} from './taskCompletionDomain.mjs';
import {taskWorktreeDomainHandlers} from './taskWorktreeDomain.mjs';
import {taskIntegrationDomainHandlers} from './taskIntegrationDatabaseDomain.mjs';
import {sessionWorkspaceDomainHandlers} from './sessionWorkspaceDomain.mjs';
import {sessionForkDomainHandlers} from './sessionForkDomain.mjs';
import {managedSandboxDomainHandlers} from './managedSandboxDomain.mjs';
import {workspaceContinuationDomainHandlers} from './workspaceContinuationDomain.mjs';
import {workWorkspaceDataHandlers} from './workWorkspaceDataCommands.mjs';
import {initialMessageTitleDomainHandlers} from './initialMessageTitleDomain.mjs';
export function createWorkWorkspaceDomain(store) {
 if(isMainThread)throw new Error("Work/Workspace database commands require the central database Worker.");
 const handlers={...childStop,...autoFollow,commitScheduledWorkEvent, commitScheduledDispatch, readScheduledRunGroups,...childDiscardDomain,...workWorkspaceDataHandlers,...initialMessageTitleDomainHandlers,...workSessionStartupDomainHandlers,...workTaskDomainHandlers,...taskCompletionDomainHandlers,...taskWorktreeDomainHandlers,...taskIntegrationDomainHandlers,...sessionWorkspaceDomainHandlers,...sessionForkDomainHandlers,...managedSandboxDomainHandlers,...workspaceContinuationDomainHandlers};
 return Object.fromEntries(Object.entries(handlers).map(([name,handler])=>[name,(...args)=>handler(store,...args)]));
}
