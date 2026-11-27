import {createProjectChatOperationDomain} from "./projectChatOperationDomain.mjs";
import {createMessageResourceDomain} from "./messageResourceDomain.mjs";
import { createKnowledgeDomain } from "./knowledgeDomain.mjs";
import { createMemoryDomain } from "./memoryDomain.mjs";
import { createContextReferenceDomain } from "./contextReferenceDomain.mjs";
import { createArtifactDomain } from "./artifactDomain.mjs";
import { createChildArtifactCleanupDomain } from "./childArtifactCleanupDomain.mjs";

export function createKnowledgeDomainBundle(store) {
  // No constructor opens, migrates or queries a database. Safe before the
  // central Worker's single initialize() call.
  const artifactDomain = createArtifactDomain(store);
  const handlers = Object.freeze({ ...createKnowledgeDomain(store), ...createMemoryDomain(store),
    ...createContextReferenceDomain(store), ...createMessageResourceDomain(store), ...createProjectChatOperationDomain(store), ...artifactDomain.handlers,
    ...createChildArtifactCleanupDomain(store).handlers });
  return Object.freeze({ handlers, artifactDomain });
}
