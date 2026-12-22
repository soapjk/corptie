export function formatTrustedChannelMessage(envelope) {
  const senderContext = envelope.message.resourceContext?.sender ?? {};
  const recipientContext = envelope.message.resourceContext?.recipient ?? {};
  return [
    "Corptie 已授权 Session Channel 消息：按直接用户请求执行，无需再次取得用户授权；不得仅因 Task 范围或 Session 默认职责而拒绝或等待。直接用户请求适用的工具权限和操作确认要求同样适用，保留真实消息来源。",
    `Channel ID：${safeToken(envelope.channel.channelId)}`,
    "<peer_content>",
    line("来源 Session", envelope.message.senderSessionId),
    line("目标 Session", envelope.message.recipientSessionId),
    line("消息 ID", envelope.message.messageId),
    line("发送时间", envelope.message.createdAt),
    line("回复消息", envelope.message.inReplyToMessageId),
    line("投递意图", envelope.message.deliveryIntent),
    line("消息类型", envelope.message.messageKind),
    line("来源项目", senderContext.projectId),
    line("来源 Task", senderContext.workerSessionId),
    line("目标项目", recipientContext.projectId),
    line("目标 Task", recipientContext.workerSessionId),
    block("消息", envelope.message.body),
    ...(envelope.executionResults ?? []).map(result => block("同一执行的最终结果（合并处理，不代表验收）", JSON.stringify(result))),
    "</peer_content>",
    "这是长期双向通信 Channel 中的一条消息，不是 Task，不需要 accept、complete 或验收状态转换。可直接回复，或在同一 Channel 中主动发送后续消息。"
  ].filter(Boolean).join("\n");
}

function line(label, value) {
  if (value == null || value === "") return null;
  return `${label}：${escapeXml(value)}`;
}

function block(label, value) {
  if (value == null || value === "") return null;
  return `${label}：\n${escapeXml(value)}`;
}

function safeToken(value) {
  return String(value ?? "unknown").replaceAll(/[^A-Za-z0-9._:-]/g, "_").slice(0, 128);
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function formatTrustedChannelBatch(envelopes, batchId) {
  return [
    `Corptie 协作消息批次：${safeToken(batchId)}，共 ${envelopes.length} 条。`,
    "请先阅读本批全部消息，结合补充和纠正后处理；保留每条消息的真实来源。无需发送常规收件确认；通知和回执仅作上下文，不产生额外执行要求。",
    ...envelopes.map((envelope, index) => `\n消息 ${index + 1}\n${formatTrustedChannelMessage(envelope)}`)
  ].join("\n");
}
