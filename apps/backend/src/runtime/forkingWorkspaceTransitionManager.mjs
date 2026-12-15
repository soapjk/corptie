import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "../application/projectWorkspaceOutcome.mjs";
import { randomUUID } from "node:crypto";
import { buildWorkspaceHandoff } from "../application/workspaceHandoff.mjs";
import {
  permissionSnapshotFromAppServerResponse,
  validateWorkspaceInstructionSources,
  workspaceTransitionContext
} from "../utils/workspaceTransitionValidation.mjs";
import {
  providerContractHashFromReceipt,
  toolDefinitionsContractHash
} from "../application/hostToolCatalog.mjs";

export class ForkingWorkspaceTransitionManager {
  constructor(options) {
    this.store = options.store;
    this.beginWorkspaceTransition = options.beginWorkspaceTransition ?? (input => this.store.beginWorkspaceTransition(input));
    this.prepareCandidateAttachment = options.prepareCandidateAttachment;
    this.providerPort = options.providerPort;
    if (!this.providerPort) throw new TypeError("Workspace transition manager requires a Provider session port.");
    this.requiredInstructionSources = options.requiredInstructionSources
      ?? (async () => []);
    this.globalInstructionSources = options.globalInstructionSources
      ?? (async () => []);
    this.sourceTimelineItems = options.sourceTimelineItems
      ?? (async () => []);
    this.confirmToolSchema = options.confirmToolSchema ?? null;
    this.compressHandoff = options.compressHandoff ?? null;
    this.resolveModelWindow = options.resolveModelWindow ?? null;
    this.prepareToolMaterialization = options.prepareToolMaterialization ?? null;
    this.usesFixedGateway = options.usesFixedGateway ?? (() => false);
    this.onRouteCommitted = options.onRouteCommitted ?? null;
  }

  async #buildHandoff({ logical, transition, target, targetCwd, lastCompletedTurnId, response, threadOptions }) {
    const sessionId = logical.legacySessionId;
    const providerId = logical.activeBinding.providerId;
    const model = response.model ?? response.thread?.model ?? threadOptions.model;
    const snapshot = sessionId && await this.store.getSessionContextUsage?.(sessionId);
    const contextWindow = response.modelContextWindow ?? response.contextWindow ?? response.thread?.modelContextWindow
      ?? (model && snapshot?.providerId === providerId && snapshot.model === model ? snapshot.context?.contextWindow : null)
      ?? (model ? await this.resolveModelWindow?.(providerId, model) : null);
    const handoff = await buildWorkspaceHandoff({
      contextWindow,
      existingTokens: 1_024 + Buffer.byteLength(JSON.stringify([
        threadOptions.developerInstructions, threadOptions.dynamicTools
      ])),
      inputTokens: Buffer.byteLength(transition.continuationPrompt ?? ""),
      context: {
        sourceCwd: logical.activeBinding.boundCwd, targetCwd, lastCompletedTurnId,
        sourceThreadId: transition.sourceThreadId, targetRepositoryId: target.repositoryId,
        targetWorktreeId: target.worktreeId, targetHeadOid: target.headOid
      },
      readPage: cursor => this.sourceTimelineItems({
        logicalSessionId: logical.logicalSessionId, sessionId, bindingId: logical.activeBinding.bindingId,
        lastCompletedTurnId, sourceThreadId: transition.sourceThreadId, cursor
      }),
      compress: this.compressHandoff && ((source, summaryTokens) => this.compressHandoff({
        source, summaryTokens, sessionId, providerId, cwd: targetCwd, model
      }))
    });
    if (handoff === null) {
      throw Object.assign(new Error("The target model has insufficient context for the Session handoff."),
        { code: "WORKSPACE_HANDOFF_BUDGET_EXHAUSTED" });
    }
    return handoff;
  }

  async #advanceTransition(transitionId,patch){
    const expected=await this.store.getWorkspaceTransition(transitionId);
    return (await this.store.advanceWorkspaceTransition(expected,patch));
  }
  async #pathEffect(scope,phase,perform){
    const claim=await this.store.claimWorkspacePathEffect(scope,phase);
    if(claim.completed)return claim.result;
    let result;
    try{result=await perform();}catch(error){if(isWorkspaceOutcomeUnknown(error))throw error;await this.store.settleWorkspaceProviderEffect(claim,{outcome:'rejected',error:{code:error.code,message:error.message}});throw error;}
    try{await this.store.settleWorkspaceProviderEffect(claim,{outcome:'completed',result});}catch(error){throw workspaceOutcomeUnknown('Provider changed the workspace path but its receipt is unconfirmed.',error);}
    return result;
  }
  async #providerEffect(transition,phase,perform) {
    const claim=await this.store.claimWorkspaceProviderEffect(transition.transitionId,phase);
    if(claim.completed)return claim.result;
    let result;
    try { result=await perform(); }
    catch(error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      await this.store.settleWorkspaceProviderEffect(claim,{outcome:'rejected',error:{code:error.code,message:error.message}});
      throw error;
    }
    try {await this.store.settleWorkspaceProviderEffect(claim,{outcome:'completed',result});}
    catch(error){throw workspaceOutcomeUnknown('Provider completed but its transition receipt is not confirmed.',error);}
    return result;
  }
  async switchWorkspace(input) {
    const logical = (await this.store.getLogicalSession(input.logicalSessionId));
    if (!logical?.activeBinding) {
      throw new Error(`Logical session ${input.logicalSessionId} has no active route.`);
    }
    const target = (await this.requireAvailableTarget(input.targetWorktreeId));
    if (target.commonGitDirCanonicalPath) {
      // The transition owns a durable reference to this checkout. Register
      // only that target, including checkouts created outside Corptie.
      await this.store.upsertGitWorkspaceSnapshot({ partial: true,
        repository: { id: target.repositoryId, commonGitDirCanonicalPath: target.commonGitDirCanonicalPath },
        worktrees: [target], inventoryVersion: target.inventoryVersion, observedAt: target.observedAt });
    }
    let strategy = logical.repositoryId && target.repositoryId !== logical.repositoryId
      ? "handoff"
      : "fork";
    const activeTurnId = input.activeTurnId || null;
    const lastCompletedTurnId = input.lastCompletedTurnId
      || (!activeTurnId ? `corptie-empty:${logical.activeBinding.bindingId}` : null);
    const transitionId = input.transitionId || `workspace-transition:${randomUUID()}`;
    if (!activeTurnId && !lastCompletedTurnId) {
      throw new Error("A completed source turn is required before forking a workspace.");
    }
    const transition = (await this.beginWorkspaceTransition({
      transitionId,
      logicalSessionId: input.logicalSessionId,
      targetWorktreeId: target.worktreeId,
      targetCwd: target.canonicalPath || target.path,
      sourceRoutingVersion: logical.routingVersion,
      lastCompletedTurnId,
      resumeGoalAfterTransition: Boolean(activeTurnId),
      continuationPrompt: activeTurnId
        ? workspaceContinuationPrompt(input.continuationPrompt, transitionId)
        : null,
      strategy,
      phase: activeTurnId ? "waitingForTurn" : "preflighting"
    }));
    if (activeTurnId) {
      return {
        status: "waitingForTurn",
        transition,
        activeTurnId
      };
    }
    return (await this.continueWorkspaceTransition(transition.transitionId, input));
  }

  async restartSession(input) {
    const logical = (await this.store.getLogicalSession(input.logicalSessionId));
    if (!logical?.activeBinding) {
      throw new Error(`Logical session ${input.logicalSessionId} has no active route.`);
    }
    const activeTurnId = input.activeTurnId || null;
    const lastCompletedTurnId = input.lastCompletedTurnId
      || (!activeTurnId ? `corptie-empty:${logical.activeBinding.bindingId}` : null);
    const transitionId = input.transitionId || `session-restart:${randomUUID()}`;
    if (!activeTurnId && !lastCompletedTurnId) {
      throw new Error("A completed source turn is required before restarting a session.");
    }
    const transition = (await this.beginWorkspaceTransition({
      transitionId,
      logicalSessionId: input.logicalSessionId,
      targetWorktreeId: logical.activeWorkspaceId,
      targetCwd: logical.activeBinding.boundCwd,
      sourceRoutingVersion: logical.routingVersion,
      lastCompletedTurnId,
      resumeGoalAfterTransition: Boolean(activeTurnId),
      continuationPrompt: activeTurnId
        ? workspaceContinuationPrompt(input.continuationPrompt, transitionId)
        : null,
      strategy: "fork",
      phase: activeTurnId ? "waitingForTurn" : "preflighting"
    }));
    if (activeTurnId) {
      return { status: "waitingForTurn", transition, activeTurnId };
    }
    return (await this.continueWorkspaceTransition(transition.transitionId, input));
  }

  async continueWorkspaceTransition(transitionId, input = {}) {
    let candidateResponse = null;
    let instructionValidation = null;
    let handoffTurnId = null;
    let toolConfirmation = null;
    const transition = (await this.store.getWorkspaceTransition(transitionId));
    if (!transition) throw new Error(`Workspace transition ${transitionId} was not found.`);
    if (transition.phase === "committed") {
      return {
        status: "committed",
        transition,
        logicalSession: (await this.store.getLogicalSession(transition.logicalSessionId))
      };
    }
    if (transition.phase === "failed") {
      throw new Error(`Workspace transition ${transitionId} has already failed.`);
    }
    const logical = (await this.store.getLogicalSession(transition.logicalSessionId));
    if (!logical?.activeBinding
      || logical.activeThreadId !== transition.sourceThreadId
      || logical.routingVersion !== transition.sourceRoutingVersion) {
      throw new Error("The source workspace route changed before the transition could continue.");
    }
    const lastCompletedTurnId = input.lastCompletedTurnId || transition.lastCompletedTurnId;
    if (!lastCompletedTurnId) {
      throw new Error("The active turn must complete before the workspace transition can continue.");
    }
    const target = (await this.resolveTransitionTarget(transition));
    const targetCwd = target.canonicalPath || target.path;
    const newBindingId = `binding:${randomUUID()}`;
    try {
      (await this.#advanceTransition(transitionId, {
        phase: "preflighting",
        lastCompletedTurnId
      }));
      const requiredTargetSources = await this.requiredInstructionSources({
        cwd: targetCwd,
        repositoryId: target.repositoryId,
        worktreeId: target.worktreeId
      });
      const globalInstructionSources = await this.globalInstructionSources();
      if (this.prepareCandidateAttachment) {
        const attachment = await this.prepareCandidateAttachment(logical, newBindingId);
        input = { ...input, ...attachment };
      }
      const permission = logical.activeBinding.permissionSnapshot ?? {};
      const threadOptions = {
        instructionSources: requiredTargetSources,
        sourceThreadId: transition.sourceThreadId,
        model: input.model,
        cwd: targetCwd,
        runtimeWorkspaceRoots: [targetCwd],
        approvalPolicy: input.approvalPolicy
          ?? permission.approvalPolicy
          ?? "on-request",
        sandbox: input.sandbox
          ?? coarseSandboxMode(permission.sandboxPolicy)
          ?? "workspace-write",
        permissions: input.permissions,
        dynamicTools: input.dynamicTools,
        dynamicToolConfirmation: input.dynamicToolConfirmation,
        dynamicToolAgentId: input.dynamicToolAgentId,
        dynamicToolMetadata: replacementDynamicToolMetadata(
          input.dynamicToolMetadata,
          newBindingId,
          transition.sourceRoutingVersion + 1,
          Number(logical.activeBinding.bindingGeneration ?? 1) + 1
        ),
        config: input.config,
        developerInstructions: input.developerInstructions,
        threadSource: "user",
        excludeTurns: false
      };
      (await this.#advanceTransition(transitionId, { phase: "forking" }));
      let strategy = transition.strategy;
      if (strategy === "fork") {
        try {
          requireExactDynamicToolConfirmation(
            transition.sourceThreadId,
            threadOptions,
            "PROVIDER_TOOL_SCHEMA_FORK_UNSUPPORTED"
          );
          candidateResponse = await this.#providerEffect(transition,"fork",()=>this.providerPort.forkThread(transition.sourceThreadId, {
            ...threadOptions,
            lastTurnId: lastCompletedTurnId,
            // Corptie owns continuation delivery above the Provider boundary.
            // Native Provider goal continuation would race that durable delivery.
            deferGoalContinuation: true
          }));
        } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
          if (!isForkUnsupported(error) || input.allowHandoffFallback === false) throw error;
          strategy = "handoff";
          (await this.#advanceTransition(transitionId, {
            phase: "forking",
            strategy
          }));
        }
      }
      if (strategy === "handoff") {
        candidateResponse = await this.#providerEffect(transition,"start",()=>this.providerPort.startThread(threadOptions));
      }
      const newThreadId = candidateResponse?.thread?.id;
      if (!newThreadId) {
        throw new Error(`Codex ${strategy === "handoff" ? "thread/start" : "thread/fork"} returned no thread id.`);
      }
      toolConfirmation = await this.confirmCandidateToolSchema(newThreadId, threadOptions);
      (await this.#advanceTransition(transitionId, {
        phase: "validatingInstructions",
        newThreadId,
        toolConfirmation
      }));
      if (candidateResponse.cwd !== targetCwd && candidateResponse.thread?.cwd !== targetCwd) {
        throw new Error(`The ${strategy === "handoff" ? "new" : "forked"} Codex thread did not bind to the target workspace.`);
      }
      instructionValidation = await validateWorkspaceInstructionSources({
        sourceCwd: logical.activeBinding.boundCwd,
        targetCwd,
        instructionSources: candidateResponse.instructionSources ?? [],
        requiredTargetSources,
        globalInstructionSources
      });
      if (!instructionValidation.valid) {
        throw new Error(`The ${strategy === "handoff" ? "new" : "forked"} Codex thread loaded invalid workspace instruction sources.`);
      }
      if (input.sandboxPolicy) {
        await this.#providerEffect(transition,"settings",()=>this.providerPort.updateThreadSettings(newThreadId, {
          cwd: targetCwd,
          approvalPolicy: input.approvalPolicy
            ?? candidateResponse.approvalPolicy
            ?? permission.approvalPolicy,
          sandboxPolicy: input.sandboxPolicy
        }));
      }
      if (strategy === "handoff") {
        const handoff = await this.#buildHandoff({
          logical, transition, target, targetCwd, lastCompletedTurnId, response: candidateResponse, threadOptions
        });
        const started = await this.#providerEffect(transition,"handoff-turn",()=>this.providerPort.startTurn(newThreadId, handoff, {
          cwd: targetCwd,
          approvalPolicy: input.approvalPolicy
            ?? candidateResponse.approvalPolicy
            ?? permission.approvalPolicy,
          sandbox: input.sandbox
            ?? coarseSandboxMode(input.sandboxPolicy ?? permission.sandboxPolicy)
            ?? "workspace-write",
          permissions: input.permissions,
          idempotencyKey: `workspace-handoff:${transitionId}`
        }));
        handoffTurnId = started?.turn?.id ?? null;
        if (!handoffTurnId) {
          throw new Error("Codex turn/start returned no handoff turn id.");
        }
        (await this.#advanceTransition(transitionId, {
          phase: "validatingInstructions",
          newThreadId,
          handoffTurnId,
          toolConfirmation
        }));
      }
      (await this.#advanceTransition(transitionId, {
        phase: "committingRoute",
        newThreadId
      }));
      const permissionSnapshot = permissionSnapshotFromAppServerResponse(candidateResponse);
      if (input.sandboxPolicy) permissionSnapshot.sandboxPolicy = input.sandboxPolicy;
      const toolMaterialization = await this.prepareBindingToolMaterialization({
        bindingId: newBindingId,
        logical,
        transition,
        target,
        targetCwd,
        candidateResponse,
        newThreadId,
        threadOptions,
        toolConfirmation,
        strategy,
        recovered: false
      });
      const switched = (await this.store.commitWorkspaceTransition(transitionId, {
        logicalSessionId: transition.logicalSessionId,
        bindingId: newBindingId,
        providerThreadId: newThreadId,
        providerId: candidateResponse.providerId,
        providerSessionId: candidateResponse.providerSessionId,
        boundCwd: targetCwd,
        forkedAtTurnId: lastCompletedTurnId,
        instructionSources: instructionValidation.instructionSources,
        permissionSnapshot,
        ...toolMaterialization
      }));
      const sourceThreadDeletion = await this.deleteSupersededThread(transition.sourceThreadId);
      const event = {
        logicalSessionId: switched.logicalSessionId,
        providerThreadId: switched.activeThreadId,
        deletedProviderThreadId: transition.sourceThreadId,
        sourceThreadDeleted: sourceThreadDeletion.deleted,
        sourceThreadDeletionError: sourceThreadDeletion.error,
        worktreeId: switched.activeWorkspaceId,
        repositoryId: switched.repositoryId,
        cwd: targetCwd,
        routingVersion: switched.routingVersion,
        newBindingId,
        toolConfirmation,
        transitionId,
        strategy,
        handoffTurnId,
        transitionContext: workspaceTransitionContext({
          sourceCwd: logical.activeBinding.boundCwd,
          targetCwd,
          instructionSources: instructionValidation.instructionSources
        })
      };
      await this.onRouteCommitted?.(event);
      return {
        status: "committed",
        transition: (await this.store.getWorkspaceTransition(transitionId)),
        logicalSession: switched,
        event
      };
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      const newThreadId = candidateResponse?.thread?.id;
      if (newThreadId) {
        (await this.store.recordProviderThreadBinding({
          providerThreadId: newThreadId,
          logicalSessionId: transition.logicalSessionId,
          worktreeId: transition.targetWorktreeId,
          boundCwd: target.canonicalPath || target.path,
          parentThreadId: transition.sourceThreadId,
          forkedAtTurnId: lastCompletedTurnId,
          instructionSources: candidateResponse.instructionSources ?? [],
          permissionSnapshot: permissionSnapshotFromAppServerResponse(candidateResponse),
          providerId: candidateResponse.providerId,
          providerSessionId: candidateResponse.providerSessionId,
          routingVersion: transition.sourceRoutingVersion + 1,
          state: instructionValidation && !instructionValidation.valid ? "invalid" : "orphaned"
        }));
      }
      (await this.#advanceTransition(transitionId, {
        phase: "failed",
        newThreadId,
        toolConfirmation,
        error: {
          message: error.message,
          instructionValidation
        }
      }));
      throw error;
    }
  }

  async recoverWorkspaceTransition(transitionId, input = {}) {
    const transition = (await this.store.getWorkspaceTransition(transitionId));
    if (!transition) throw new Error(`Workspace transition ${transitionId} was not found.`);
    if (transition.phase === "committed") {
      return {
        status: "committed",
        transition,
        logicalSession: (await this.store.getLogicalSession(transition.logicalSessionId))
      };
    }
    if (transition.phase === "failed") {
      return { status: "failed", transition };
    }
    const effects=await this.store.readWorkspaceProviderEffects(transitionId);
    if(effects.some(effect=>['executing','unknown'].includes(effect.outcome))
      ||transition.phase==='forking'&&!transition.newThreadId&&effects.some(effect=>effect.outcome==='completed'))
      throw workspaceOutcomeUnknown('A Provider transition was attempted before restart; reconcile its recorded result before continuing.');
    if (["waitingForTurn", "preflighting"].includes(transition.phase)) {
      const logical = (await this.store.getLogicalSession(transition.logicalSessionId));
      const sessionId = logical?.legacySessionId;
      const unsettled = sessionId ? (await this.store.listUnsettledSessionTurns(sessionId)) : [];
      if (unsettled.length > 0) {
        return { status: "waitingForTurn", transition };
      }
      const lastCompletedTurnId = (sessionId
        ? (await this.store.latestCompletedSessionTurn(sessionId, logical?.activeBinding?.bindingId))?.turn_id
        : null) ?? transition.lastCompletedTurnId;
      return (await this.continueWorkspaceTransition(transitionId, {
        ...input,
        lastCompletedTurnId
      }));
    }
    if (transition.phase === "forking" && !transition.newThreadId) {
      (await this.#advanceTransition(transitionId, {
        phase: "failed",
        error: {
          message: "Recovery could not uniquely identify the forked thread; the original route remains active."
        }
      }));
      return {
        status: "failed",
        transition: (await this.store.getWorkspaceTransition(transitionId))
      };
    }
    if (!transition.newThreadId) {
      throw new Error(`Workspace transition ${transitionId} has no recoverable forked thread.`);
    }
    const logical = (await this.store.getLogicalSession(transition.logicalSessionId));
    const target = (await this.resolveTransitionTarget(transition));
    const targetCwd = target.canonicalPath || target.path;
    const newBindingId = `binding:${randomUUID()}`;
    let response = null;
    let validation = null;
    let handoffTurnId = null;
    let toolConfirmation = null;
    try {
      if (this.prepareCandidateAttachment) {
        const attachment = await this.prepareCandidateAttachment(logical, newBindingId);
        input = { ...input, ...attachment };
      }
      const threadOptions = {
        cwd: targetCwd,
        instructionSources: await this.requiredInstructionSources({ cwd: targetCwd, repositoryId: target.repositoryId, worktreeId: target.worktreeId }),
        runtimeWorkspaceRoots: [targetCwd],
        dynamicTools: input.dynamicTools,
        dynamicToolConfirmation: transition.toolConfirmation ?? input.dynamicToolConfirmation,
        dynamicToolAgentId: input.dynamicToolAgentId,
        dynamicToolMetadata: replacementDynamicToolMetadata(
          input.dynamicToolMetadata,
          newBindingId,
          transition.sourceRoutingVersion + 1,
          Number(logical.activeBinding.bindingGeneration ?? 1) + 1
        ),
        config: input.config,
        developerInstructions: input.developerInstructions
      };
      requireExactDynamicToolConfirmation(transition.newThreadId, threadOptions);
      response = await this.#providerEffect(transition,"resume",()=>this.providerPort.resumeThread(transition.newThreadId, threadOptions));
      toolConfirmation = await this.confirmCandidateToolSchema(transition.newThreadId, threadOptions);
      if (response.cwd !== targetCwd && response.thread?.cwd !== targetCwd) {
        throw new Error("The recovered Codex thread is not bound to the target workspace.");
      }
      validation = await validateWorkspaceInstructionSources({
        sourceCwd: logical.activeBinding.boundCwd,
        targetCwd,
        instructionSources: response.instructionSources ?? [],
        requiredTargetSources: await this.requiredInstructionSources({
          cwd: targetCwd,
          repositoryId: target.repositoryId,
          worktreeId: target.worktreeId
        }),
        globalInstructionSources: await this.globalInstructionSources()
      });
      if (!validation.valid) {
        throw new Error("The recovered Codex thread loaded invalid workspace instruction sources.");
      }
      if (transition.strategy === "handoff") {
        handoffTurnId = transition.handoffTurnId ?? null;
        if (!handoffTurnId) {
          const handoff = await this.#buildHandoff({
            logical, transition, target, targetCwd, lastCompletedTurnId: transition.lastCompletedTurnId, response, threadOptions
          });
          const permission = logical.activeBinding.permissionSnapshot ?? {};
          const started = await this.#providerEffect(transition,"handoff-turn",()=>this.providerPort.startTurn(transition.newThreadId, handoff, {
            cwd: targetCwd,
            approvalPolicy: response.approvalPolicy
              ?? permission.approvalPolicy
              ?? "on-request",
            sandbox: coarseSandboxMode(permission.sandboxPolicy) ?? "workspace-write",
            idempotencyKey: `workspace-handoff:${transitionId}`
          }));
          handoffTurnId = started?.turn?.id ?? null;
          if (!handoffTurnId) {
            throw new Error("Codex turn/start returned no recovered handoff turn id.");
          }
          (await this.#advanceTransition(transitionId, {
            phase: "validatingInstructions",
            newThreadId: transition.newThreadId,
            handoffTurnId,
            toolConfirmation
          }));
        }
      }
      (await this.#advanceTransition(transitionId, {
        phase: "committingRoute",
        newThreadId: transition.newThreadId,
        toolConfirmation
      }));
      const toolMaterialization = await this.prepareBindingToolMaterialization({
        bindingId: newBindingId,
        logical,
        transition,
        target,
        targetCwd,
        candidateResponse: response,
        newThreadId: transition.newThreadId,
        threadOptions,
        toolConfirmation,
        strategy: transition.strategy,
        recovered: true
      });
      const switched = (await this.store.commitWorkspaceTransition(transitionId, {
        logicalSessionId: transition.logicalSessionId,
        bindingId: newBindingId,
        providerThreadId: transition.newThreadId,
        providerId: response.providerId,
        providerSessionId: response.providerSessionId,
        boundCwd: targetCwd,
        forkedAtTurnId: transition.lastCompletedTurnId,
        instructionSources: validation.instructionSources,
        permissionSnapshot: permissionSnapshotFromAppServerResponse(response),
        ...toolMaterialization
      }));
      const sourceThreadDeletion = await this.deleteSupersededThread(transition.sourceThreadId);
      const event = {
        logicalSessionId: switched.logicalSessionId,
        providerThreadId: switched.activeThreadId,
        deletedProviderThreadId: transition.sourceThreadId,
        sourceThreadDeleted: sourceThreadDeletion.deleted,
        sourceThreadDeletionError: sourceThreadDeletion.error,
        worktreeId: switched.activeWorkspaceId,
        repositoryId: switched.repositoryId,
        cwd: targetCwd,
        routingVersion: switched.routingVersion,
        newBindingId,
        toolConfirmation,
        transitionId,
        strategy: transition.strategy,
        handoffTurnId,
        recovered: true,
        transitionContext: workspaceTransitionContext({
          sourceCwd: logical.activeBinding.boundCwd,
          targetCwd,
          instructionSources: validation.instructionSources
        })
      };
      await this.onRouteCommitted?.(event);
      return {
        status: "committed",
        transition: (await this.store.getWorkspaceTransition(transitionId)),
        logicalSession: switched,
        event
      };
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      (await this.store.recordProviderThreadBinding({
        providerThreadId: transition.newThreadId,
        logicalSessionId: transition.logicalSessionId,
        worktreeId: transition.targetWorktreeId,
        boundCwd: targetCwd,
        parentThreadId: transition.sourceThreadId,
        forkedAtTurnId: transition.lastCompletedTurnId,
        instructionSources: response?.instructionSources ?? [],
        permissionSnapshot: permissionSnapshotFromAppServerResponse(response ?? {}),
        routingVersion: transition.sourceRoutingVersion + 1,
        state: validation && !validation.valid ? "invalid" : "orphaned"
      }));
      (await this.#advanceTransition(transitionId, {
        phase: "failed",
        newThreadId: transition.newThreadId,
        toolConfirmation: toolConfirmation ?? transition.toolConfirmation,
        error: { message: error.message, instructionValidation: validation }
      }));
      throw error;
    }
  }

  async deleteSupersededThread(threadId) {
    if (!threadId || typeof this.providerPort.deleteThread !== "function") {
      return {
        deleted: false,
        error: "Codex client does not support thread/delete."
      };
    }
    try {
      await this.providerPort.deleteThread(threadId);
      return { deleted: true, error: null };
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      console.warn(`[workspace-transition] committed route but could not delete superseded thread=${threadId} error=${error.message}`);
      return { deleted: false, error: error.message };
    }
  }

  async reconcileActiveWorkspacePath(logicalSessionId, input = {}) {
    const logical = (await this.store.getLogicalSession(logicalSessionId));
    if (!logical?.activeBinding || !logical.activeWorkspaceId) {
      throw new Error(`Logical session ${logicalSessionId} has no active Git workspace route.`);
    }
    const target = (await this.requireAvailableTarget(logical.activeWorkspaceId));
    const targetCwd = target.canonicalPath || target.path;
    const sourceCwd = logical.activeBinding.boundCwd;
    if (targetCwd === sourceCwd) {
      return { status: "unchanged", logicalSession: logical };
    }
    if (input.activeTurnId) {
      return { status: "waitingForTurn", logicalSession: logical, activeTurnId: input.activeTurnId };
    }

    const permission = logical.activeBinding.permissionSnapshot ?? {};
    const sandboxPolicy = rewriteWorkspacePath(
      permission.sandboxPolicy,
      sourceCwd,
      targetCwd
    );
    const threadOptions = {
      cwd: targetCwd,
      instructionSources: await this.requiredInstructionSources({ cwd: targetCwd, repositoryId: target.repositoryId, worktreeId: target.worktreeId }),
      runtimeWorkspaceRoots: [targetCwd],
      approvalPolicy: input.approvalPolicy ?? permission.approvalPolicy,
      sandbox: coarseSandboxMode(sandboxPolicy),
      permissions: input.permissions,
      dynamicTools: input.dynamicTools,
      dynamicToolConfirmation: input.dynamicToolConfirmation,
      dynamicToolAgentId: input.dynamicToolAgentId,
      dynamicToolMetadata: input.dynamicToolMetadata,
      config: input.config,
      developerInstructions: input.developerInstructions
    };
    requireExactDynamicToolConfirmation(logical.activeThreadId, threadOptions);
    const effectScope={logicalSessionId,routingVersion:logical.routingVersion,bindingId:logical.activeBinding.bindingId,worktreeId:logical.activeWorkspaceId,targetCwd};
    await this.#pathEffect(effectScope,'settings',()=>this.providerPort.updateThreadSettings(logical.activeThreadId, {
      cwd: targetCwd,
      approvalPolicy: input.approvalPolicy ?? permission.approvalPolicy,
      sandboxPolicy,
      permissions: input.permissions
    }));
    const response = await this.#pathEffect(effectScope,'resume',()=>this.providerPort.resumeThread(logical.activeThreadId, threadOptions));
    const toolConfirmation = await this.confirmCandidateToolSchema(logical.activeThreadId, threadOptions);
    if (response.cwd !== targetCwd && response.thread?.cwd !== targetCwd) {
      throw new Error("The updated Codex thread did not bind to the moved workspace path.");
    }
    const validation = await validateWorkspaceInstructionSources({
      targetCwd,
      instructionSources: response.instructionSources ?? [],
      requiredTargetSources: await this.requiredInstructionSources({
        cwd: targetCwd,
        repositoryId: target.repositoryId,
        worktreeId: target.worktreeId
      }),
      globalInstructionSources: await this.globalInstructionSources()
    });
    if (!validation.valid) {
      throw new Error("The updated Codex thread loaded invalid workspace instruction sources.");
    }
    const responsePermission = permissionSnapshotFromAppServerResponse(response);
    const switched = (await this.store.rebindActiveWorkspacePath({
      logicalSessionId,
      providerThreadId: logical.activeThreadId,
      worktreeId: logical.activeWorkspaceId,
      boundCwd: targetCwd,
      routingVersion: logical.routingVersion,
      instructionSources: validation.instructionSources,
      permissionSnapshot: {
        ...permission,
        ...responsePermission,
        cwd: targetCwd,
        runtimeWorkspaceRoots: [targetCwd],
        sandboxPolicy
      }
    }));
    const event = {
      logicalSessionId: switched.logicalSessionId,
      providerThreadId: switched.activeThreadId,
      worktreeId: switched.activeWorkspaceId,
      repositoryId: switched.repositoryId,
      cwd: targetCwd,
      routingVersion: switched.routingVersion,
      newBindingId: switched.activeBinding?.bindingId ?? null,
      toolConfirmation,
      strategy: "settingsUpdate",
      previousCwd: sourceCwd,
      transitionContext: workspaceTransitionContext({
        sourceCwd,
        targetCwd,
        instructionSources: validation.instructionSources
      })
    };
    await this.onRouteCommitted?.(event);
    return { status: "rebound", logicalSession: switched, event };
  }

  async confirmCandidateToolSchema(threadId, threadOptions) {
    if (!Array.isArray(threadOptions.dynamicTools)) return null;
    const confirm = this.confirmToolSchema
      ?? (typeof this.providerPort.confirmThreadToolPlan === "function"
        ? ({ threadId: candidateThreadId, dynamicTools }) => (
            this.providerPort.confirmThreadToolPlan(candidateThreadId, dynamicTools)
          )
        : null);
    if (!confirm) {
      throw dynamicToolConfirmationError(
        "The Provider did not expose a Tool schema confirmation boundary."
      );
    }
    const proof = await confirm({
      threadId,
      dynamicTools: threadOptions.dynamicTools,
      dynamicToolAgentId: threadOptions.dynamicToolAgentId,
      dynamicToolMetadata: threadOptions.dynamicToolMetadata
    });
    return requireExactDynamicToolConfirmation(threadId, {
      ...threadOptions,
      dynamicToolConfirmation: normalizeDynamicToolConfirmation(proof)
    });
  }

  async prepareBindingToolMaterialization(input) {
    const sourceBinding = input.logical.activeBinding;
    const providerId = input.candidateResponse?.providerId
      ?? sourceBinding?.providerId
      ?? "codex-app-server";
    if (this.usesFixedGateway(providerId) && !input.toolConfirmation) {
      return { providerMetadata: { toolDelivery: "restricted_gateway" } };
    }
    if (!this.prepareToolMaterialization) return {};
    const providerSessionId = input.candidateResponse?.providerSessionId
      ?? input.newThreadId;
    return { toolMaterialization: await this.prepareToolMaterialization({
      transitionId: input.transition.transitionId,
      logicalSessionId: input.logical.logicalSessionId,
      sessionId: input.logical.legacySessionId ?? null,
      sourceBinding,
      binding: {
        bindingId: input.bindingId,
        providerThreadId: input.newThreadId,
        providerId,
        providerSessionId,
        logicalSessionId: input.logical.logicalSessionId,
        worktreeId: input.target.worktreeId,
        repositoryId: input.target.repositoryId,
        boundCwd: input.targetCwd,
        routingVersion: input.transition.sourceRoutingVersion + 1,
        bindingGeneration: Number(sourceBinding?.bindingGeneration ?? 1) + 1
      },
      dynamicTools: input.threadOptions.dynamicTools,
      dynamicToolConfirmation: input.toolConfirmation,
      dynamicToolAgentId: input.threadOptions.dynamicToolAgentId,
      dynamicToolMetadata: input.threadOptions.dynamicToolMetadata,
      strategy: input.strategy,
      recovered: input.recovered
    }) };
  }

  async requireAvailableTarget(worktreeId) {
    const target = (await this.store.getGitWorktree(worktreeId));
    if (!target || target.availability !== "available") {
      throw new Error(`Target worktree ${worktreeId} is not available.`);
    }
    return target;
  }

  async resolveTransitionTarget(transition) {
    if (transition.targetWorktreeId) {
      return (await this.requireAvailableTarget(transition.targetWorktreeId));
    }
    if (!transition.targetCwd) {
      throw new Error(`Workspace transition ${transition.transitionId} has no target cwd.`);
    }
    return {
      worktreeId: null,
      repositoryId: null,
      path: transition.targetCwd,
      canonicalPath: transition.targetCwd,
      headOid: null
    };
  }
}

export function workspaceContinuationPrompt(value = null, transitionId = null) {
  const remaining = typeof value === "string" ? value.trim() : "";
  return [
    transitionId ? `<corptie_workspace_continuation id="${transitionId}">` : "<corptie_workspace_continuation>",
    "Corptie has finished switching this Session to the requested Worktree.",
    "Continue the task that was in progress before the switch from the current checkpoint.",
    "Do not repeat completed work. Re-inspect the current workspace state, then carry out the remaining steps autonomously.",
    "If this continuation id already appears earlier in Provider context, treat this delivery as recovery: do not duplicate finished changes and continue only genuinely remaining work.",
    remaining ? `Checkpoint supplied before the switch:\n${remaining}` : null,
    "</corptie_workspace_continuation>"
  ].filter(Boolean).join("\n\n");
}

function requireExactDynamicToolConfirmation(threadId, options = {}, errorCode = null) {
  if (!Array.isArray(options.dynamicTools)) return null;
  const proof = normalizeDynamicToolConfirmation(options.dynamicToolConfirmation);
  const expectedContractHash = toolDefinitionsContractHash(options.dynamicTools);
  const providerRevision = proof?.providerRevision ?? "";
  const exactThreadRevision = providerRevision.startsWith(`thread-start:${threadId}:`)
    || providerRevision.startsWith(`thread-fork-inherited:${threadId}:`);
  const exactCount = proof?.providerDefinitionsCount === options.dynamicTools.length;
  if (!proof
    || !exactThreadRevision
    || providerContractHashFromReceipt(proof, options.dynamicTools) !== expectedContractHash
    || !exactCount) {
    throw dynamicToolConfirmationError(
      "The Tool schema proof did not match the Provider thread and exact Tool definitions.",
      errorCode
    );
  }
  const providerObservationKind = providerRevision.startsWith(`thread-start:${threadId}:`)
    ? "thread_start_accepted"
    : "thread_fork_inherited";
  if (proof.providerObservationKind !== providerObservationKind) {
    throw dynamicToolConfirmationError(
      "The Tool schema proof observation did not match its Provider revision.",
      errorCode
    );
  }
  return {
    providerRevision,
    providerDefinitionsHash: proof.providerDefinitionsHash,
    providerContractHash: expectedContractHash,
    providerDefinitionsCount: options.dynamicTools.length,
    providerObservationKind
  };
}

function normalizeDynamicToolConfirmation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return {
    providerRevision: typeof value.providerRevision === "string"
      ? value.providerRevision.trim()
      : "",
    providerDefinitionsHash: typeof value.providerDefinitionsHash === "string"
      ? value.providerDefinitionsHash.trim()
      : "",
    providerContractHash: typeof value.providerContractHash === "string"
      ? value.providerContractHash.trim()
      : "",
    providerDefinitionsCount: value.providerDefinitionsCount == null
      ? null
      : Number(value.providerDefinitionsCount),
    // Read legacy transition payloads, but emit only the canonical Provider proof field.
    providerObservationKind: typeof value.providerObservationKind === "string"
      ? value.providerObservationKind.trim()
      : (typeof value.observationKind === "string" ? value.observationKind.trim() : "")
  };
}

function replacementDynamicToolMetadata(value, providerBindingId, routingVersion, bindingGeneration) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return {
    ...value,
    providerBindingId,
    routingVersion,
    bindingGeneration
  };
}

function dynamicToolConfirmationError(message, code = null) {
  const error = new Error(message);
  error.code = code ?? "PROVIDER_TOOL_APPLICATION_UNCONFIRMED";
  return error;
}

function coarseSandboxMode(sandboxPolicy) {
  const type = typeof sandboxPolicy === "string" ? sandboxPolicy : sandboxPolicy?.type;
  return new Map([
    ["workspaceWrite", "workspace-write"],
    ["workspace-write", "workspace-write"],
    ["readOnly", "read-only"],
    ["read-only", "read-only"],
    ["dangerFullAccess", "danger-full-access"],
    ["danger-full-access", "danger-full-access"]
  ]).get(type);
}

export function isForkUnsupported(error) {
  const code = error?.code ?? error?.rpcCode ?? error?.data?.code;
  if (code === -32601 || [
    "METHOD_NOT_FOUND",
    "UNSUPPORTED_METHOD",
    "CAPABILITY_UNSUPPORTED",
    "NOT_IMPLEMENTED",
    "PROVIDER_TOOL_SCHEMA_FORK_UNSUPPORTED",
    // A missing source Session cannot be forked, but this operation is still
    // pre-Turn and can safely use the existing bounded local handoff path.
    "PROVIDER_SESSION_UNAVAILABLE"
  ].includes(code)) {
    return true;
  }
  return /(thread\/fork|fork).*(not found|unsupported|not implemented|unknown method)/i
    .test(String(error?.message ?? ""));
}

export function rewriteWorkspacePath(value, sourceCwd, targetCwd) {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteWorkspacePath(item, sourceCwd, targetCwd));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      rewriteWorkspacePath(item, sourceCwd, targetCwd)
    ]));
  }
  if (typeof value !== "string") return value;
  if (value === sourceCwd) return targetCwd;
  return value.startsWith(`${sourceCwd}/`)
    ? `${targetCwd}${value.slice(sourceCwd.length)}`
    : value;
}
