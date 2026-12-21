import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldToLiveWork } from "node:timers/promises";
import { atomicWriteJson } from "../runtime/dataRootLayout.mjs";
import { recoveredFinalItemEvent } from "./providerEventEnvelope.mjs";
import { persistProviderFact } from "./persistProviderFact.mjs";

// Closed list of local facts. Recovery must never invoke a transport, claim
// external work, or execute a method supplied by a message.
const facts = new Set(["admitUserMessage", "projectLiveMessageStart", "projectLiveMessageEnd",
  "recordMessageDispatchReceipt", "recordMessageDispatchFailure", "settleRuntimeQueueDispatch",
  "settleCoordinationDeliveryDispatch", "ingestProviderEvent", "ingestProviderObservation"]);
const transient = new Set(["STORE_QUEUE_TIMEOUT", "STORE_QUEUE_FULL", "STORE_WORKER_UNAVAILABLE",
  "STORE_WORKER_STARTUP_TIMEOUT", "STORE_WORKER_STARTUP_FAILED", "STORE_WORKER_EXITED",
  "STORE_WORKER_FAILED", "STORE_WRITE_NOT_COMMITTED", "STORE_NOT_READY", "STORE_READ_TIMEOUT",
  "STORE_UNAVAILABLE", "SQLITE_BUSY", "SQLITE_IOERR", "SQLITE_FULL", "SQLITE_CANTOPEN"]);
const unavailable = error => error.storageBusy || transient.has(error.code)
  || (error.code === "ERR_SQLITE_ERROR" && [5, 6, 10, 13, 14].includes(error.errcode & 255));
const closed = () => Object.assign(new Error("Conversation persistence is closing"), {code: "STORE_CLOSED"});

export class ConversationPersistence {
  constructor(store, { root = join(homedir(), "Library", "Application Support", "Corptie", "PendingMessages"),
    directory, activeReference, warn = code => console.warn("[conversation-persistence]", code) } = {}) {
    this.store = store;
    this.activeReference = activeReference;
    const previous = join(root, createHash("sha256").update(store.dbPath).digest("hex"));
    this.directory = directory ?? previous;
    this.previousDirectory = directory && directory !== previous ? previous : null;
    this.warn = warn;
    this.pending = new Set();
    this.backlog = [];
    this.serial = 0;
    this.delay = 0;
  }

  // Reserve before awaiting the preceding message or a route read. Keep the
  // existing arguments by reference. Only an outage creates files.
  stage(method, args, view) {
    if (!facts.has(method)) throw new Error("Unsupported conversation fact");
    const record = { method, args, view, requestId: randomUUID() };
    this.pending.add(record);
    if (this.delay || this.closing) this.save(record);
    return record;
  }

  save(record) {
    if (record.saving || record.file) return;
    const { method, args, requestId } = record;
    const name = Date.now() + "-" + String(++this.serial).padStart(10, "0") + "-" + requestId + ".json";
    const path = join(this.directory, name);
    // Serialize file I/O during a large outage. One failed file must not stop
    // the rest, and the in-memory copy remains available on a full volume.
    this.saving = record.saving = Promise.resolve(this.saving).then(async () => {
      if (!this.pending.has(record)) return;
      await atomicWriteJson(path, { method, args, requestId, finalItems: record.finalItems });
      record.file = path;
    }).catch(error => {
      this.fileFailed = true;
      this.warn(error.code);
    }).finally(() => { record.saving = null; });
  }

  async forget(record) {
    this.pending.delete(record);
    if (record.saving) await record.saving;
    if (record.file) await unlink(record.file).catch(error => this.warn(error.code));
  }

  // Probe with one actual operation. No extra queries or per-message timers.
  async run(operation) {
    if (this.closing) throw closed();
    if (!this.delay) {
      try { return await operation(); }
      catch (error) {
        if (!unavailable(error) || this.closing) throw error;
      }
    }
    return new Promise((resolve, reject) => {
      this.backlog.push({ operation, resolve, reject });
      if (!this.delay) this.backoff();
    });
  }

  backoff() {
    if (this.stopping) { void this.close(); return; }
    if (!this.delay || this.fileFailed) {
      this.fileFailed = false;
      for (const record of this.pending) this.save(record);
    }
    this.delay = Math.min(15_000, this.delay * 2 || 1000);
    this.timer = setTimeout(() => this.drain(), this.delay);
    this.timer.unref?.();
  }

  async drain() {
    while (!this.closing && this.backlog.length) {
      const head = this.backlog[0];
      try { head.resolve(await head.operation()); }
      catch (error) {
        if (unavailable(error) && !this.closing) return this.backoff();
        head.reject(error);
      }
      this.backlog.shift();
      await yieldToLiveWork();
    }
    this.delay = 0;
  }

  async commit(record, after) {
    try {
      if (after) await after;
      const result = await this.run(async () => {
        const { method, args, requestId } = record;
        // Only reconcile interrupted operations. The existing receipt was
        // committed in the same transaction as the mutation.
        if (record.verify) {
          const receipt = await this.store.readStoreWriteReceipt(requestId);
          if (receipt) {
            if (receipt.method !== method) throw new Error("Conversation receipt method mismatch");
            if (!receipt.resultJson && !record.restored) throw Object.assign(new Error("Missing committed result"), {committed:true});
            return receipt.resultJson ? JSON.parse(receipt.resultJson).value : null;
          }
          record.verify = false;
        }
        if (record.finalItems && method === "ingestProviderEvent" && args[0]?.type === "turn.completed") {
          // A native terminal may be the only notification carrying a final
          // answer. The existing history guard refuses a different or newer answer.
          for (const item of record.finalItems) {
            if (item.type === "agentMessage" && item.turnId === args[0].turnId)
              await this.store.ingestProviderEvent(recoveredFinalItemEvent(args[0], item, args[0].receivedAt));
          }
          record.finalItems = undefined;
        }
        try { return await this.store.command(method, args, { requestId }); }
        catch (error) {
          if (error.committed || error.outcome === "unknown" || error.code === "STORE_UNAVAILABLE") {
            record.verify = true;
            if (error.requestId !== requestId) throw Object.assign(new Error("Unconfirmed conversation write", {cause:error}), {outcome:"unknown"});
            throw Object.assign(new Error("Awaiting conversation receipt"), { code:"STORE_UNAVAILABLE" });
          }
          throw error;
        }
      });
      await this.forget(record);
      return result;
    } catch (error) {
      if (this.closing || error.outcome === "unknown") {
        this.save(record);
      } else {
        const retired = ["SESSION_NOT_FOUND", "SESSION_PERMANENTLY_DELETED"].includes(error.code);
        if (record.restored && !error.committed && !retired) this.pending.delete(record);
        else await this.forget(record);
      }
      throw error;
    }
  }

  async restore() {
    // Drain earlier interrupted sends using their original request IDs.
    if (this.previousDirectory) await this.restoreFrom(this.previousDirectory);
    if (!this.closing) await this.restoreFrom(this.directory);
  }

  async restoreFrom(directory) {
    const files = await readdir(directory).catch(error => {
      if (error.code !== "ENOENT") this.warn(error.code);
      return [];
    });
    for (const file of files.sort()) {
      if (!/^\d+-\d+-[\da-f-]+\.json$/.test(file)) continue;
      const path = join(directory, file);
      try {
        const { method, args, requestId, finalItems } = JSON.parse(await readFile(path, "utf8"));
        if (!facts.has(method) || !Array.isArray(args) || !file.endsWith("-" + requestId + ".json")
          || (method === "admitUserMessage" && !args[1]?.dispatchStartedAt && !args[0]?.source?.liveDispatchReserved))
          throw new Error("Invalid conversation recovery record");
        const record = { method, args, requestId, finalItems, file: path, verify: true, restored: true };
        this.pending.add(record);
        await this.commit(record);
      } catch (error) {
        this.warn(error.code ?? "RECOVERY_RECORD_INVALID");
        if (this.closing) return;
      }
    }
  }

  stageEvent(event, binding) {
    const sessionId = binding.metadata?.session?.id ?? binding.sessionId;
    const { bindingId, routingVersion } = event;
    return this.stage("ingestProviderEvent", [event], { sessionId, bindingId, routingVersion, event });
  }

  live(sessionId) {
    if (!this.pending.size) return [];
    const reference = this.activeReference?.(sessionId);
    if (!reference) return [];
    const views = [];
    const answers = new Set();
    for (const { view, finalItems } of this.pending) {
      if (view?.sessionId !== sessionId || view.bindingId !== reference.bindingId
          || view.routingVersion !== reference.routingVersion) continue;
      if (view.event?.type === "assistant.message.completed") answers.add(view.event.payload?.item?.id);
      // Some terminal notifications only have an answer in the native cache.
      for (const item of finalItems ?? []) {
        if (item.type === "agentMessage" && item.turnId === view.event.turnId && !answers.has(item.id))
          views.push({item});
      }
      views.push(view);
    }
    return views;
  }

  async shutdown() {
    this.stopping = true;
    if (this.delay) await this.close();
  }

  async close() {
    this.closing = true;
    clearTimeout(this.timer);
    for (const entry of this.backlog.splice(0)) entry.reject(closed());
    await Promise.all([...this.pending].map(record => { this.save(record); return record.saving; }));
  }
}

export function writeConversationFact(store, method, args, { after, view, record } = {}) {
  const persistence = store.conversationPersistence;
  if (persistence) return persistence.commit(record ?? persistence.stage(method, args, view), after);
  const write = () => persistProviderFact(() => method === "admitUserMessage" || method === "settleCoordinationDeliveryDispatch"
    ? store.command(method, args) : store[method](...args), { critical: true });
  return after ? after.then(write) : write();
}
