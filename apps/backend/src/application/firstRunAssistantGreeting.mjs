import { firstRunGreetingId, FIRST_RUN_GREETING_SOURCE } from "./firstRunProductGuide.mjs";

// Product-owned introduction, persisted through the shared timeline used by
// desktop and mobile. No Provider request or synthetic user turn is needed.
export function ensureFirstRunAssistantGreeting(store, sessionId, language = "zh-Hans") {
  const id = firstRunGreetingId(sessionId);
  return store.runInTransaction(() => {
    if (store.getSessionItem(sessionId, id)) return;
    const item = {
      id, type: "agentMessage", title: "Corptie", status: "completed",
      turnId: id, turnStatus: "completed", presentationRole: "assistant",
      text: language.toLowerCase().startsWith("zh") ? "你好，把仓库地址或 Corptie 所在电脑的文件夹路径发给我，我可以帮你创建项目。想从零开始，直接告诉我你想做什么。"
        : "Hi, I can set up a project if you send me a repository URL or a folder path on the computer running Corptie. If you’re starting from scratch, tell me what you want to build.",
      createdAt: new Date().toISOString(),
      source: FIRST_RUN_GREETING_SOURCE
    };
    store.upsertTimelineItemProjection(sessionId, { ...item, rawMetadataJSON: JSON.stringify(item) });
  });
}
