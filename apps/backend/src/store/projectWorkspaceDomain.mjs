import * as childStop from "./parentChildStopDomain.mjs";
import * as autoFollow from "./worktreeAutoFollowDomain.mjs";
import {commitScheduledWorkEvent, commitScheduledDispatch, readScheduledRunGroups} from "./scheduledSessionEventDomain.mjs";
import * as childDiscardDomain from "./childTaskDiscardDomain.mjs";
import {isMainThread} from 'node:worker_threads';
import {projectSessionStartupDomainHandlers} from './projectSessionStartupDomain.mjs';
import {createProjectTaskDatabaseDomain, projectTaskDomainHandlers} from './projectTaskDomainCommands.mjs';
import {childDeliveryApprovalDomainHandlers} from './childDeliveryApprovalDomain.mjs';
import {taskWorktreeDomainHandlers} from './taskWorktreeDomain.mjs';
import {taskIntegrationDomainHandlers} from './taskIntegrationDatabaseDomain.mjs';
import {sessionWorkspaceDomainHandlers} from './sessionWorkspaceDomain.mjs';
import {sessionForkDomainHandlers} from './sessionForkDomain.mjs';
import {managedSandboxDomainHandlers} from './managedSandboxDomain.mjs';
import {workspaceContinuationDomainHandlers} from './workspaceContinuationDomain.mjs';
import {projectWorkspaceDataHandlers} from './projectWorkspaceDataCommands.mjs';
import {initialMessageTitleDomainHandlers} from './initialMessageTitleDomain.mjs';
export function createProjectWorkspaceDomain(store, childDelivery, sessionApplication) {
 if(isMainThread)throw new Error("Project/Workspace database commands require the central database Worker.");
 const handlers={...childStop,...autoFollow,commitScheduledWorkEvent, commitScheduledDispatch, readScheduledRunGroups,...childDiscardDomain,...projectWorkspaceDataHandlers,...initialMessageTitleDomainHandlers,...projectSessionStartupDomainHandlers,...projectTaskDomainHandlers,...childDeliveryApprovalDomainHandlers,...taskWorktreeDomainHandlers,...taskIntegrationDomainHandlers,...sessionWorkspaceDomainHandlers,...sessionForkDomainHandlers,...managedSandboxDomainHandlers,...workspaceContinuationDomainHandlers};
 handlers.claimSessionCleanupItem = (db,actor,requestId,item,target) =>
   projectWorkspaceDataHandlers.claimSessionCleanupItem(db,actor,requestId,item,target,childDelivery);
 // The writer commits the impact check, project removal and durable Session
 // erasure together. No Provider or filesystem work runs inside this transaction.
 handlers.projectTaskDeleteProject = (db, id, expectedImpact) => {
   const { projectService } = createProjectTaskDatabaseDomain(db);
   const deleted = projectService.deleteProject(id, expectedImpact);
   sessionApplication.retireDeletedProjectDiscussion(id);
   return deleted;
 };
 return Object.fromEntries(Object.entries(handlers).map(([name,handler])=>[name,(...args)=>handler(store,...args)]));
}
