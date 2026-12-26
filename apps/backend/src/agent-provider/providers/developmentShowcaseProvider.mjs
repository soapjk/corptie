import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CallbackAgentProvider } from "../callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES as capability } from "../contracts.mjs";
import { logError } from "../../utils/errorDiagnostics.mjs";

// A local transcript player for the seeded Development sessions only. It has
// no tools, account, network, workspace access or ability to create sessions.
export const showcaseProviderId = "showcase-local";
export const showcaseName = language => language === "en" ? "Local Demo" : "本地演示";
export const showcaseMarker = language => language === "en" ? ".showcase-v2-en-ready" : ".showcase-v2-ready";
const threadKey = id => showcaseProviderId + ":" + id;

export function showcaseLanguage(environment, root) {
  if (environment !== "development" || !root || basename(root) !== "data") return null;
  const match = /^showcase-[a-z0-9-]{1,32}(\.en)?$/.exec(basename(dirname(root)));
  if (!match) return null;
  const language = match[1] ? "en" : "zh";
  const marker = join(root, showcaseMarker(language));
  if (!lstatSync(marker, { throwIfNoEntry: false })?.isDirectory() || realpathSync(root) !== root
      || lstatSync(join(root, ".preview-only"), { throwIfNoEntry: false })) return null;
  return language;
}

export function createShowcaseThread(store, { sessionId, language, replies }) {
  const providerSessionId = randomUUID();
  const bindingId = "binding:" + randomUUID();
  store.setRuntimeState(threadKey(providerSessionId), { sessionId, bindingId, language, replies });
  return { providerId: showcaseProviderId, providerSessionId, providerThreadId: threadKey(providerSessionId), bindingId };
}

export function createShowcaseProvider({ store, language, publishNativeAcpEvent: publish, ingestNativeAcpEvent: ingest }) {
  const active = new Map();
  const displayName = showcaseName(language);
  async function threadFor(reference) {
    const thread = await store.getRuntimeState(threadKey(reference.providerSessionId));
    if (!thread || thread.language !== language || reference.providerId !== showcaseProviderId
        || thread.sessionId !== reference.sessionId || thread.sessionId !== reference.logicalSessionId
        || thread.bindingId !== reference.bindingId) {
      throw Object.assign(new Error("Local demo session binding changed."), {
        code: "SESSION_BINDING_CHANGED", dispatchState: "not_sent"
      });
    }
    return thread;
  }

  async function play(reference, turn, answer) {
    const turnId = turn.id;
    const itemId = turnId + ":answer";
    const persist = event => ingest(reference, event, publish(reference, event));
    let terminal = "turn.completed";
    try {
      const characters = Array.from(answer);
      for (let end = 0; end < characters.length;) {
        await delay(65);
        if (turn.cancelled) { terminal = "turn.cancelled"; break; }
        end = Math.min(end + 8, characters.length);
        const final = end === characters.length;
        const item = { id: itemId, turnId, type: "agentMessage", text: characters.slice(0, end).join(""),
          status: final ? "completed" : "streaming", ...(final && { presentationRole: "final_answer" }) };
        const event = { turnId, itemId, type: final ? "assistant.message.completed" : "assistant.message.delta", payload: { item } };
        if (final) await persist(event);
        else publish(reference, event);
      }
    } catch (error) {
      terminal = "turn.failed";
      throw error;
    } finally {
      active.delete(reference.providerSessionId);
      await persist({ turnId, type: terminal, payload: terminal === "turn.failed" ? { error: "Local demo reply failed" } : {} });
    }
  }

  return new CallbackAgentProvider({
    id: showcaseProviderId, displayName, transport: "local",
    capabilities: [capability.SESSION_BINDING_PROBE, capability.CONVERSATION_SEND, capability.CONVERSATION_INTERRUPT]
  }, {
    async probeBinding(reference) {
      await threadFor(reference);
      return { ready: true };
    },
    async send(reference, message, context = {}) {
      const { replies } = await threadFor(reference);
      if (active.has(reference.providerSessionId)) throw Object.assign(new Error("Local demo is busy."), {
        code: "SESSION_BUSY", dispatchState: "not_sent"
      });
      const input = typeof message === "string" ? message : message.text;
      const text = /test|replay|验证|测试|回放/i.test(input) ? replies.test
        : /plan|steps|计划|步骤/i.test(input) ? replies.plan : replies.summary;
      const turn = { id: context.idempotencyKey || randomUUID(), cancelled: false };
      active.set(reference.providerSessionId, turn);
      void play(reference, turn, "**" + displayName + "**\n\n" + (text || replies.summary))
        .catch(error => logError("showcase.reply", error, { sessionId: reference.sessionId }));
      return { queued: true, delivery: "accepted", turnId: turn.id, turn: { id: turn.id } };
    },
    interrupt(reference, context) {
      const turn = active.get(reference.providerSessionId);
      const expected = context?.expectedExecution?.turnId;
      if (turn && (!expected || turn.id === expected)) turn.cancelled = true;
    }
  });
}
