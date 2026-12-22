import { randomUUID } from "node:crypto";
import { AGENT_PROVIDER_CAPABILITIES } from "../contracts.mjs";
import {
  ProviderSessionRecoveryPort, SessionRecoveryCoordinator,
  renderReplayManifestForProvider, stableRecoveryHash
} from "../../application/sessionRecovery.mjs";
import { compressSessionRecoveryHandoff } from "../../application/sessionRecoveryHandoff.mjs";
import { desiredToolDomainIds } from "../../application/sessionToolBindingProjection.mjs";

// Composition of the shared recovery protocol. Codex-specific branches below
// preserve its existing empty-thread and exact dynamic-tool proof requirements;
// other Providers continue through registry capabilities and the shared port.
export function createSessionRecoveryComposition({
  withRouteWrite, store, agentProviderRegistry, runBackgroundAgent, toolHostService,
  sessionApplicationService, codexRuntime, prospectiveToolHostBinding,
  toolHostMaterializationCoordinator, emitEvent
}) {
  const sessionRecoveryCoordinator = new SessionRecoveryCoordinator({
    withRouteWrite, store,
    resolveProviderDescriptor: (providerId) => agentProviderRegistry.get(providerId).descriptor,
    compressHandoff: ({ attempt, source }) => compressSessionRecoveryHandoff(runBackgroundAgent, {
      source, cwd: attempt.boundCwd, providerId: attempt.providerId, sessionId: attempt.sessionId
    }),
    providerPort: new ProviderSessionRecoveryPort({
      createReplacement: async ({ attempt, manifest }) => {
        const storedSession = attempt.session ?? await store.getSession(attempt.sessionId);
        const recoveryToolContext = {
          purpose: "session-recovery",
          actorId: storedSession?.agentId ?? null,
          sessionId: attempt.sessionId,
          logicalSessionId: attempt.logicalSessionId,
          sessionKind: storedSession?.sessionKind ?? "legacy",
          projectId: attempt.projectId,
          workerSessionId: attempt.workerSessionId,
          desiredToolDomains: desiredToolDomainIds(attempt.toolCatalog)
        };
        const bindingId = `binding:${randomUUID()}`;
        const preparedToolHost = await toolHostService.prepareSession(attempt.providerId, recoveryToolContext, {
          candidateBindingId: bindingId
        });
        const recoveryContext = manifest && renderReplayManifestForProvider(manifest);
        const roots = !manifest && attempt.permissionSnapshot?.runtimeWorkspaceRoots;
        const created = await sessionApplicationService.createSessionForRouteTransition(attempt.providerId, {
          title: storedSession?.title ?? "Recovered Session",
          cwd: attempt.boundCwd,
          model: storedSession?.external?.currentModel ?? undefined,
          reasoningLevel: storedSession?.external?.currentReasoningLevel ?? undefined,
          runtimeWorkspaceRoots: roots || [attempt.boundCwd],
          sessionKind: storedSession?.sessionKind ?? "legacy",
          sandbox: attempt.session?.external.sandbox ?? attempt.permissionSnapshot?.sandbox,
          approvalPolicy: attempt.session?.external.approvalPolicy ?? attempt.permissionSnapshot?.approvalPolicy,
          ...(manifest && { recoveryContext }),
          instructionSources: attempt.instructionSources,
          metadata: {
            logicalSessionId: attempt.logicalSessionId,
            ...(manifest && { recoveryAttemptId: attempt.attemptId, replayManifestHash: stableRecoveryHash(manifest) })
          }
        }, {
          ...recoveryToolContext,
          deferSessionBinding: true,
          preparedToolHost
        });
        const providerThreadId = created?.external?.threadId ?? created?.external?.sessionId ?? created?.id;
        const providerSessionId = created?.external?.sessionId ?? created?.external?.threadId ?? created?.id;
        if (!providerThreadId || !providerSessionId || created?.status === "failed" ||
            providerThreadId === attempt.sourceThreadId || providerSessionId === attempt.sourceProviderSessionId) {
          const creationError = new Error("Provider did not create a usable replacement Session.");
          creationError.code = "RECOVERY_REPLACEMENT_INVALID";
          throw creationError;
        }
        return {
          providerThreadId,
          providerSessionId,
          bindingId,
          sessionProjection: created,
          ...(manifest && { recoveryContextHash: stableRecoveryHash(recoveryContext), replayManifestHash: stableRecoveryHash(manifest) })
        };
      },
      resumeReplacement: async ({ attempt, replacement, manifest, manifestHash }) => {
        if (attempt.providerId !== "codex-app-server") return replacement;
        const storedSession = await store.getSession(attempt.sessionId);
        const recoveryToolContext = {
          purpose: "session-recovery-resume-empty-target",
          actorId: storedSession?.agentId ?? null,
          sessionId: attempt.sessionId,
          logicalSessionId: attempt.logicalSessionId,
          sessionKind: storedSession?.sessionKind ?? "legacy",
          projectId: attempt.projectId,
          workerSessionId: attempt.workerSessionId,
          desiredToolDomains: desiredToolDomainIds(attempt.toolCatalog)
        };
        const preparedToolHost = await toolHostService.prepareSession(attempt.providerId, recoveryToolContext, {
          candidateBindingId: replacement.bindingId
        });
        const providerAttachment = preparedToolHost.providerAttachment;
        try {
          await codexRuntime.inspectEmptyThreadForRouteCommit(replacement.providerThreadId, {
            recoveryAttemptId: attempt.attemptId,
            cwd: attempt.boundCwd,
            runtimeWorkspaceRoots: [attempt.boundCwd],
            ...providerAttachment
          });
          return replacement;
        } catch (error) {
          if (error?.code !== "PROVIDER_EMPTY_THREAD_UNRECOVERABLE" || error?.safeToRecreate !== true) {
            throw error;
          }
          return sessionRecoveryCoordinator.providerPort.createReplacement({
            attempt,
            manifest,
            manifestHash
          });
        }
      },
      attachToolHost: async ({ attempt, replacement }) => {
        if (!replacement.toolConfirmation && toolHostService.usesFixedGateway?.(attempt.providerId)) {
          return { toolDelivery: "restricted_gateway" };
        }
        const storedSession = attempt.session ?? await store.getSession(attempt.sessionId);
        const prospectiveBinding = await prospectiveToolHostBinding({
          logicalSessionId: attempt.logicalSessionId,
          binding: {
            bindingId: replacement.bindingId,
            providerThreadId: replacement.providerThreadId,
            providerId: attempt.providerId,
            providerSessionId: replacement.providerSessionId,
            worktreeId: attempt.worktreeId,
            repositoryId: attempt.repositoryId,
            boundCwd: attempt.boundCwd,
            routingVersion: attempt.sourceRoutingVersion + 1,
            bindingGeneration: attempt.targetBindingGeneration
          },
          session: storedSession
        });
        const replacementInput = {
          binding: prospectiveBinding,
          desiredDomains: desiredToolDomainIds(attempt.toolCatalog)
        };
        const materialization = await toolHostMaterializationCoordinator.prepareDesiredReplacement(replacementInput);
        if (!attempt.attemptId) return { materialization };
        return {
          catalogHash: stableRecoveryHash(attempt.toolCatalog),
          catalogGeneration: attempt.toolCatalog?.appliedCatalogVersion ?? null,
          domains: materialization?.appliedDomains ?? attempt.toolCatalog?.appliedDomains ?? [],
          materialization
        };
      },
      applyInstructions: async ({ attempt }) => ({
        sourcesHash: stableRecoveryHash(attempt.instructionSources)
      }),
      replayContext: async ({ replacement, manifest, manifestHash }) => ({
        manifestHash,
        acknowledged: replacement.replayManifestHash === manifestHash
          && replacement.recoveryContextHash === stableRecoveryHash(renderReplayManifestForProvider(manifest)),
        injectedAtCreation: replacement.replayManifestHash === manifestHash
          && replacement.recoveryContextHash === stableRecoveryHash(renderReplayManifestForProvider(manifest)),
        sideEffectsObserved: false,
        mode: "trusted_system_context_injection"
      }),
      stabilizeReplacement: async ({ attempt, replacement }) => {
        const descriptor = agentProviderRegistry.get(attempt.providerId).descriptor;
        if (!descriptor.capabilities.includes(AGENT_PROVIDER_CAPABILITIES.SESSION_RECOVERY_STABILIZE)) {
          const error = new Error(`Agent Provider ${attempt.providerId} cannot prove that a recovery Session is durable.`);
          error.code = "CAPABILITY_UNSUPPORTED";
          throw error;
        }
        const storedSession = await store.getSession(attempt.sessionId);
        const recoveryToolContext = {
          purpose: "session-recovery-stabilization",
          actorId: storedSession?.agentId ?? null,
          sessionId: attempt.sessionId,
          logicalSessionId: attempt.logicalSessionId,
          sessionKind: storedSession?.sessionKind ?? "legacy",
          projectId: attempt.projectId,
          workerSessionId: attempt.workerSessionId,
          desiredToolDomains: desiredToolDomainIds(attempt.toolCatalog)
        };
        const preparedToolHost = await toolHostService.prepareSession(attempt.providerId, recoveryToolContext, {
          candidateBindingId: replacement.bindingId
        });
        const providerAttachment = preparedToolHost?.providerAttachment;
        return agentProviderRegistry.invoke(
          attempt.providerId,
          AGENT_PROVIDER_CAPABILITIES.SESSION_RECOVERY_STABILIZE,
          {
            sessionId: attempt.sessionId,
            logicalSessionId: attempt.logicalSessionId,
            bindingId: replacement.bindingId,
            providerId: attempt.providerId,
            providerSessionId: replacement.providerSessionId,
            routingVersion: attempt.sourceRoutingVersion + 1,
            metadata: { session: replacement.sessionProjection }
          },
          {
            ...recoveryToolContext,
            boundCwd: attempt.boundCwd,
            toolHost: preparedToolHost
              ? { ...preparedToolHost, providerAttachment }
              : null
          }
        );
      },
      validateReplacement: async ({ attempt, replacement }) => {
        const storedSession = await store.getSession(attempt.sessionId);
        const recoveryToolContext = {
          purpose: "session-recovery-validation",
          actorId: storedSession?.agentId ?? null,
          sessionId: attempt.sessionId,
          logicalSessionId: attempt.logicalSessionId,
          sessionKind: storedSession?.sessionKind ?? "legacy",
          projectId: attempt.projectId,
          workerSessionId: attempt.workerSessionId,
          desiredToolDomains: desiredToolDomainIds(attempt.toolCatalog)
        };
        const preparedToolHost = await toolHostService.prepareSession(attempt.providerId, recoveryToolContext, {
          candidateBindingId: replacement.bindingId
        });
        const providerAttachment = preparedToolHost?.providerAttachment;
        const reference = {
          sessionId: attempt.sessionId,
          logicalSessionId: attempt.logicalSessionId,
          bindingId: replacement.bindingId,
          providerId: attempt.providerId,
          providerSessionId: replacement.providerSessionId,
          routingVersion: attempt.sourceRoutingVersion + 1,
          metadata: { session: replacement.sessionProjection }
        };
        const resumed = await agentProviderRegistry.invoke(
          attempt.providerId,
          AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
          reference,
          {
            ...recoveryToolContext,
            toolHost: preparedToolHost
              ? { ...preparedToolHost, providerAttachment }
              : null
          }
        );
        return {
          readable: Boolean(resumed),
          writable: replacement.sessionProjection?.capabilities?.canSend !== false,
          logicalSessionId: attempt.logicalSessionId,
          boundCwd: replacement.sessionProjection?.external?.cwd ?? attempt.boundCwd,
          worktreeId: attempt.worktreeId,
          permissionSnapshotHash: stableRecoveryHash(attempt.permissionSnapshot),
          artifactReferencesHash: stableRecoveryHash(attempt.artifactReferences)
        };
      },
      cancelReplacement: async ({ attempt, replacement }) => agentProviderRegistry.invoke(
        attempt.providerId,
        AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE,
        {
          sessionId: attempt.sessionId,
          logicalSessionId: attempt.logicalSessionId,
          bindingId: replacement.bindingId,
          providerId: attempt.providerId,
          providerSessionId: replacement.providerSessionId,
          routingVersion: attempt.sourceRoutingVersion + 1,
          metadata: { session: replacement.sessionProjection }
        },
        { purpose: "session-recovery-rollback" }
      )
    }),
    observe: ({ type, ...payload }) => {
      console.info(`[session-recovery] ${JSON.stringify({ type, ...payload })}`);
      emitEvent(type, payload, { sessionId: payload.attempt?.sessionId ?? null });
    }
  });
  return sessionRecoveryCoordinator;
}
