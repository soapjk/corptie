import { readVoiceClip, voiceClips, voiceLabel } from "../application/voiceClip.mjs";
import { readFile } from "node:fs/promises";
import { connectAcpAgent } from "./acpConnection.mjs";
import { openAcpSession } from "./acpSession.mjs";
import { measureCurrentStartup } from "../utils/startupTiming.mjs";

export async function acpPromptContent(text, images = [], audio) {
  const content = [];
  if (audio && text === voiceLabel(audio)) text = "";
  for (const clip of voiceClips(audio)) {
    const bytes = await readVoiceClip(clip);
    content.push({ type: "audio", mimeType: "audio/wav", data: bytes.toString("base64") });
  }
  for (const image of images) {
    if (!image.absolutePath) throw Object.assign(new Error("Image path is missing"), { code: "CHAT_IMAGE_MISSING" });
    const mimeType = String(image.mimeType ?? "").toLowerCase();
    if (!["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mimeType)) {
      throw Object.assign(new Error("Unsupported image format"), { code: "CHAT_IMAGE_FORMAT_UNSUPPORTED" });
    }
    content.push({ type: "image", mimeType, data: (await readFile(image.absolutePath)).toString("base64") });
  }
  if (text) content.push({ type: "text", text });
  return content;
}

export function acpMcpServers(servers = {}) {
  const pairs = record => Object.entries(record ?? {}).map(([name, value]) => ({ name, value }));
  return Object.entries(servers).map(([name, server]) => {
    if (server.type === "http" || server.type === "sse") {
      return { name, type: server.type, url: server.url, headers: pairs(server.headers) };
    }
    if (!server.command || (server.type && server.type !== "stdio")) {
      throw new Error(`Unsupported MCP server transport for ${name}`);
    }
    return { name, command: server.command, args: server.args ?? [], env: pairs(server.env) };
  });
}

// One process owns the selected credential environment for the lifetime of
// the attachment. Ignore transcript replay while attaching a stored session.
export async function openAcpConversation(options, setup, connect = connectAcpAgent) {
  let session;
  let config;
  const connection = await connect({ ...options,
    onUpdate: ({ sessionId, update }) => {
      if (!session || sessionId !== session.id) return;
      if (update.sessionUpdate === "config_option_update") config = update.configOptions;
      if (update.sessionUpdate === "current_mode_update" && session.setup.modes) session.setup.modes.currentModeId = update.currentModeId;
      options.onUpdate?.(update);
    }
  });
  try {
    session = await measureCurrentStartup("acp.session.open", () => openAcpSession(connection, setup));
    config = session.setup.configOptions ?? [];
    return {
      ...session,
      get configOptions() { return config; },
      close: connection.close,
      managedProcesses: connection.managedProcesses,
      async configure(category, value, configId) {
        const option = config.find(entry => entry.category === category && (!configId || entry.id === configId));
        if (!option && category === "model" && session.setup.models?.availableModels?.some(model => model.modelId === value)) {
          if (session.setup.models.currentModelId !== value) await session.setModel(value);
          session.setup.models.currentModelId = value;
          return;
        }
        if (!option) throw Object.assign(new Error(`Unavailable ACP option: ${category}`), { code: "CAPABILITY_UNSUPPORTED" });
        if (option.currentValue === value) return;
        const result = await session.setConfig(option.id, value);
        config = result.configOptions ?? config;
        if (category === "thought_level" && options.providerId === "codex-app-server"
            && config.find(entry => entry.id === option.id && entry.category === category)?.currentValue !== value) {
          throw Object.assign(new Error("Codex did not confirm the selected reasoning level."), {
            code: "REASONING_CONFIGURATION_UNCONFIRMED"
          });
        }
      }
    };
  } catch (error) {
    connection.close();
    throw error;
  }
}
