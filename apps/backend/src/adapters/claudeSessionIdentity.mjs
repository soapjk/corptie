import { readdir, realpath } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { userMessageWithoutSessionContext } from "../utils/sessionContextMessage.mjs";
import { isAbsolute, join, normalize } from "node:path";

// Repair old missing identity metadata, never import Provider history into the
// product timeline. Read only the authoritative isolated runtime directory.
export async function recoverClaudeSessionIdentity({ configDirectory, cwd, logicalSessionId, forDeletion = false }) {
  const missing = () => Object.assign(new Error("Claude transcript identity could not be recovered"),
    {code:"CLAUDE_TRANSCRIPT_ID_MISSING"});
  if (!configDirectory || !cwd || !logicalSessionId) {
    if (forDeletion) throw missing();
    return null;
  }
  try {
    // Task cleanup removes its worktree before reclaiming the native history.
    const canonicalCwd = await realpath(cwd).catch(error => {
      if (forDeletion && error.code === "ENOENT" && isAbsolute(cwd)) return normalize(cwd);
      throw error;
    });
    const prefix = canonicalCwd.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 100);
    const root = join(configDirectory, "projects");
    const directories = (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name.startsWith(prefix));
    const matches = new Set();
    let hasCandidates = false;
    for (const directory of directories) {
      const project = join(root, directory.name);
      for (const entry of await readdir(project, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        hasCandidates = true;
        const path = join(project, entry.name);
        const sessionId = entry.name.slice(0, -6);
        // Long-lived Sessions routinely exceed 32 MiB. Stream their identity
        // evidence instead of rejecting them or loading the whole transcript.
        const stream = createReadStream(path, { encoding: "utf8" });
        const lines = createInterface({ input: stream, crlfDelay: Infinity });
        try {
          for await (const line of lines) {
            let row;
            try { row = JSON.parse(line); } catch { continue; }
            if (row.type !== "user" || row.sessionId !== sessionId || row.cwd !== canonicalCwd) continue;
            const content = typeof row.message?.content === "string" ? row.message.content
              : (row.message?.content ?? []).filter(item => item.type === "text").map(item => item.text).join("\n");
            if (content.includes(`<corptie_direct_user_message_evidence logical_session_id="${logicalSessionId}"`)) {
              matches.add(sessionId);
              break;
            }
          }
        } finally {
          lines.close();
          stream.destroy();
        }
      }
    }
    // An empty project has nothing left to reclaim. An unreadable or
    // ambiguous project must never be treated as a successful deletion.
    if (forDeletion && hasCandidates && matches.size !== 1) throw missing();
    return matches.size === 1 ? [...matches][0] : null;
  } catch (error) {
    if (forDeletion) throw error;
    return null;
  }
}

// Claude ACP assigns the prompt UUID to the SDK user message before enqueue.
export async function readClaudeTurnsForReconciliation({ configDirectory, cwd, sessionId }) {
  if (!configDirectory || !cwd || !/^[a-zA-Z0-9_-]+$/.test(sessionId ?? "")) {
    throw new Error("Claude transcript identity is unavailable");
  }
  const canonicalCwd = await realpath(cwd);
  const root = join(configDirectory, "projects");
  const prefix = canonicalCwd.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 100);
  const paths = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const project = join(root, entry.name);
    const name = sessionId + ".jsonl";
    if ((await readdir(project, { withFileTypes: true })).some(file => file.name === name && file.isFile())) {
      paths.push(join(project, name));
    }
  }
  if (paths.length !== 1) throw new Error("Claude transcript could not be uniquely located");
  const stream = createReadStream(paths[0], { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const parents = new Map(), items = [];
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.sessionId !== sessionId || row.cwd !== canonicalCwd || row.isSidechain || !row.uuid) continue;
      const content = row.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      const text = typeof content === "string" ? content : blocks.filter(b => b.type === "text").map(b => b.text).join("\n");
      const prompt = row.type === "user" && !row.isMeta && !row.isCompactSummary
        && !blocks.some(b => b.type === "tool_result") && (text || blocks.some(b => b.type === "image"));
      const turnId = prompt ? row.uuid : parents.get(row.parentUuid);
      if (!turnId || parents.has(row.uuid)) continue;
      parents.set(row.uuid, turnId);
      if (!prompt && (row.type !== "assistant" || !text)) continue;
      const final = row.type === "assistant" && row.message?.stop_reason === "end_turn";
      items.push({ id: row.uuid, turnId, title: prompt ? "User" : "Claude",
        turnStatus: final ? "completed" : "inProgress", ...(final && { presentationRole: "final_answer" }), type: prompt ? "userMessage" : "agentMessage",
        text: prompt ? userMessageWithoutSessionContext(text) : text, createdAt: row.timestamp });
    }
    return { items };
  } finally {
    lines.close();
    stream.destroy();
  }
}
