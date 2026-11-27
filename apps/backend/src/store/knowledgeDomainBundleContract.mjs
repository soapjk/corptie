import {projectChatOperationDomainOperations} from "./projectChatOperationDomainContract.mjs";
import {messageResourceDomainOperations} from "./messageResourceDomainContract.mjs";
import { knowledgeDomainOperations } from "./knowledgeDomainContract.mjs";
import { memoryDomainOperations } from "./memoryDomainContract.mjs";
import { contextReferenceDomainOperations } from "./contextReferenceDomainContract.mjs";
import { artifactDomainOperations } from "./artifactDomainContract.mjs";
import { childArtifactCleanupDomainOperations } from "./childArtifactCleanupDomainContract.mjs";

// Pure DTO inventory; importing this file cannot import a Worker implementation.
export const knowledgeDomainBundleOperations = Object.freeze({ ...knowledgeDomainOperations, ...messageResourceDomainOperations, ...projectChatOperationDomainOperations, ...memoryDomainOperations,
  ...contextReferenceDomainOperations, ...artifactDomainOperations, ...childArtifactCleanupDomainOperations });
