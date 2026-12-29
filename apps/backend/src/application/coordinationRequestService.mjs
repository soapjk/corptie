import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";
import { BackgroundOperationQueue } from "./backgroundOperationQueue.mjs";
import { waitForProviderAcknowledgement } from "./providerDispatchDeadline.mjs";
const fault=code=>Object.assign(new Error(code),{code,statusCode:409});

export class CoordinationRequestService extends AsyncCoordinationPort {
  constructor(options){
    super(options);Object.assign(this,{turns:options.turns,nativeSession:options.nativeSession,createSession:options.createSession,deleteSession:options.deleteSession,
      buildContext:options.buildContext??(async()=>null),resolveMessage:options.resolveMessage??(async(_reference,message)=>message)});
    const concurrency=options.concurrency??4;
    // A native slot covers startup through the receipt, never the model's
    // whole turn. A single conversation can use all four startup slots.
    this.queue=new BackgroundOperationQueue({concurrency,maxPending:64});
    this.running=new Map();this.preparing=new Map();
  }
  accepts(reference, source = {}, selectedMode) {
    const session = reference.metadata?.session;
    if (typeof session?.superAgentEnabled !== "boolean") {
      return this.store.query("coordinationRequestAccepts", [reference, source]);
    }
    return session.superAgentRole === "ordinary"
      && (selectedMode ?? this.turns.enabled(reference, source))
      && !["mailbox_event", "session_channel", "automation", "background"].includes(source.type);
  }
  async executeRequestEffect({requestId}) {
    const existing = this.preparing.get(requestId);
    if (existing) {
      // Admission and queue advancement can race before prepareRun commits.
      // Do not occupy a second dispatcher slot waiting for a Provider receipt.
      existing.wakePending = true;
      return null;
    }
    const active = { controller:new AbortController(), wakePending:false };
    this.preparing.set(requestId,active);
    const flight = this.#runWakes(requestId,active);
    this.running.set(requestId,flight);
    return flight;
  }

  async #runWakes(requestId,active) {
    const { signal } = active.controller;
    try {
      let result;
      do {
        active.wakePending = false;
        const row = await this.get(requestId);
        result = row?.status === "accepted"
          ? await this.queue.run(() => this.run(requestId,signal), {priority:1,signal})
          : row;
        // A wake arriving as a blocked claim parks must be observed. Only
        // prepareRun can claim it, and there is no await before releasing it.
      } while (active.wakePending);
      return result;
    } catch (error) {
      // An unknown database or Provider outcome is not proof of a rejected
      // request. Preserve the durable phase for explicit recovery.
      if (error.outcome !== "unknown" && !/OUTCOME_UNKNOWN/.test(error.code ?? "")) {
        await this.finish(requestId,"failed",{code:error.code ?? "REQUEST_FAILED",message:error.message});
      }
      throw error;
    } finally {
      this.running.delete(requestId);
      this.preparing.delete(requestId);
    }
  }

  async run(id,signal) {
    const admission=await this.prepareRun(id);if(!admission)return null;
    const {row,main,history,cursor}=admission;
    if(!row.context_json){
      const context=this.nativeSession ? null : await this.buildContext(main,JSON.parse(row.message_json),JSON.parse(row.source_json));signal?.throwIfAborted();
      await this.saveContext(id,{attempt:row.attempt,bindingId:main.bindingId},{instructions:context?.prompt??null,history,cursor});
    }
    signal?.throwIfAborted();
    const creation=await this.prepareSessionCreation(id);if(!creation)return null;
    if(!creation.exists){
      // Admission is persisted before crossing the Provider boundary. Lost
      // responses stay uncertain; recovery never repeats Session creation.
      signal?.throwIfAborted();await this.createSession(creation.providerId,creation.input,{...creation.context,signal});
    }
    if (this.nativeSession) {
      const execution = await this.beginExecution(id, { native: true });
      if (!execution) return null;
      signal?.throwIfAborted();
      const { row, main, reference } = execution;
      const message = await this.resolveMessage(main, JSON.parse(row.message_json));
      const history = (JSON.parse(row.context_json ?? "{}").messages ?? [])
        .filter(item => item.id !== row.message_id);
      const sections = [];
      if (history.length) sections.push(`原会话历史（供参考）\n${JSON.stringify(history)}`);
      if (execution.concurrentRequests?.length) {
        sections.push(`此前仍在处理的请求（按 messageId 对照历史，仅供参考）\n${JSON.stringify(execution.concurrentRequests)}`);
      }
      const contextualMessage = sections.length ? { ...message,
        text: [...sections, `当前请求\n${message.text}`].join("\n\n") } : message;
      signal?.throwIfAborted();
      let receipt;
      try {
        receipt = await this.nativeSession.sendMessage(reference.sessionId, contextualMessage, {
          source: JSON.parse(row.source_json), idempotencyKey: `${id}:${row.attempt}`,
          signal, assertDispatchCurrent() { signal?.throwIfAborted(); }, waitForProviderAcknowledgement
        });
      } catch (error) {
        // A native request is settled only by a terminal event matching this
        // exact shadow Session, Binding and Turn, even after the wait expires.
        if (error.code !== "PROVIDER_DISPATCH_TIMEOUT" || !error.providerTurnId
            || ["not_sent", "not_dispatched"].includes(error.dispatchState)) throw error;
        receipt = { turnId: error.providerTurnId };
      }
      const bindingId = receipt.bindingId ?? reference.bindingId;
      if (!receipt.turnId || !bindingId) throw fault("REQUEST_NATIVE_RECEIPT_MISSING");
      await this.recordNativeReceipt(id, row.attempt, reference.sessionId, bindingId, receipt.turnId);
      return this.get(id);
    }
    const execution=await this.beginExecution(id);if(!execution)return null;
    signal?.throwIfAborted();
    const message=await this.resolveMessage(execution.main,JSON.parse(execution.row.message_json));
    await this.turns.send(execution.reference,message,{idempotencyKey:`${id}:${execution.row.attempt}`,source:JSON.parse(execution.row.source_json),requestId:id});
    const current=await this.get(id);
    if(current?.status==="running")await this.finish(id,"failed",{code:"REQUEST_RESULT_MISSING",message:"后台处理已结束，但没有生成结果；请查看原派发状态。"});
    return this.get(id);
  }
  async executeInterruptEffect({requestId,shadowId}) {
    const row=await this.get(requestId);if(!row||row.status!=="cancelled"||row.shadow_session_id!==shadowId)return null;
    this.preparing.get(requestId)?.controller.abort(fault("REQUEST_CANCELLED"));
    if(shadowId){const reference=await this.store.query("readCoordinationRequestReference",[shadowId]);if(reference)return this.nativeSession ? this.nativeSession.interrupt(reference.sessionId) : this.turns.interrupt(reference);}
  }
  async executeReclaimEffect(input) {
    const authority=await this.reclaimAuthority(input);if(!authority)return null;
    try{
      if(authority.logical?.activeBinding?.state==="active")await this.deleteSession(authority.logical.logicalSessionId);
      return await this.completeReclaim(input);
    }catch(error){await this.failReclaim(input,error.code??error.message).catch(()=>{});throw error;}
  }
  async cancel(mainId,id,queuedOnly=false){
    const result=await this.store.command("coordinationRequestCancel",[mainId,id,queuedOnly]);
    this.preparing.get(id)?.controller.abort(fault("REQUEST_CANCELLED"));return result;
  }
  finish(id,status,error=null){return this.store.command("coordinationRequestFinish",[id,status,error?{code:error.code??"REQUEST_FAILED",message:error.message}:null]);}
}
installCoordinationMethods(CoordinationRequestService,"requests");
