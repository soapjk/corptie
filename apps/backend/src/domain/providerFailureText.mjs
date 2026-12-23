// Provider-neutral failure text for the shared Timeline.
//
// Provider errors may contain host paths, credentials, or gateway internals, so
// only a small, actionable classification is allowed into the client timeline.
// Both Providers' terminal events go through this one function: a Claude
// failure and a Codex failure with the same cause read the same.
export function normalizeProviderFailure(error) {
  if (error && typeof error === "object" && !Array.isArray(error)) {
    const message = [error.message, error.error, error.detail]
      .find((value) => typeof value === "string" && value.trim())
      ?.trim()
      ?? "Provider turn failed.";
    return { ...error, message };
  }
  if (typeof error === "string" && error.trim()) return { message: error.trim() };
  return { message: "Provider turn failed." };
}

export function publicTurnFailureMessage(error) {
  const failure = normalizeProviderFailure(error);
  const detail = String(failure.message ?? "");
  const code = String(failure.code ?? "").toUpperCase();
  if (/Incoming ACP data exceeds|exceeds the .*gRPC message limit/i.test(detail)) {
    return "单条工具消息超过传输上限。交付文件时请使用本地文件引用，避免重发文件内容。";
  }
  if (code === "ARTIFACT_STAGE_MISSING") return "找不到当前会话的暂存文件，请检查文件是否已生成。";
  if (code === "ARTIFACT_STAGE_FORBIDDEN") return "无法读取暂存文件，请检查当前会话的文件权限。";
  if (code === "ENOSPC") return "磁盘空间不足，请释放空间后重试。";
  if (["ARTIFACT_RESOURCE_VERSION_CONFLICT", "ARTIFACT_REFERENCE_PIN_CONFLICT"].includes(code)) return "文档版本已变化，请刷新文档后再提交。";
  if (/prompt is too long|context (length|window)|context.*too long|automatic compaction failed|compaction failed/i
    .test(detail)) {
    return "上下文过长，自动压缩未能完成。请开启新会话或裁剪历史后重试。";
  }
  if (/额度已用尽|quota|insufficient_quota|credit balance/i.test(detail) || code === "PROVIDER_QUOTA_EXHAUSTED") {
    return "模型服务额度已用尽。请购买额度或切换模型后重试。";
  }
  if (code === "UPSTREAM_ACCOUNT_UNAVAILABLE" || /no eligible upstream account/i.test(detail)) {
    return "推理服务没有可用的上游账号。请检查网关账号状态后重试。";
  }
  if (code === "UPSTREAM_PROVIDER_UNAVAILABLE" || /all target providers failed/i.test(detail)) {
    return "推理网关的所有上游服务均请求失败。请检查网关和上游账号状态后重试。";
  }
  if (/model is at capacity|model.*overload|serverOverloaded/i.test(`${detail} ${code}`)) {
    return "模型服务当前容量不足。请稍后重试或切换模型。";
  }
  if (code === "AUTHENTICATION_FAILED" || /authentication failed/i.test(detail)) {
    return "模型服务认证失败。请检查当前 Provider 的凭据。";
  }
  if (code === "PERMISSION_DENIED" || /permission denied/i.test(detail)) {
    return "模型服务拒绝了请求。请检查账号和模型权限。";
  }
  if (code === "RATE_LIMITED" || /rate limit/i.test(detail)) {
    return "模型服务达到请求限额。请稍后重试。";
  }
  if (code === "PROVIDER_STREAM_ENDED_INCOMPLETE") {
    return "模型流式连接在返回完成事件前结束，请重试本轮消息。";
  }
  if (code === "REQUEST_TIMEOUT" || /timed? out/i.test(detail)) {
    return "模型服务请求超时。请检查网络后重试。";
  }
  if (code === "NETWORK_ERROR" || /network error/i.test(detail)) {
    return "无法连接模型服务。请检查网络或网关状态后重试。";
  }
  if (code === "PROVIDER_SERVICE_ERROR" || failure.statusCode === 503 || /service is temporarily unavailable/i.test(detail)) {
    const status = Number(failure.statusCode ?? failure.status);
    return `模型服务暂不可用${status === 503 ? "（HTTP 503）" : ""}。请检查网关及上游账号状态，或稍后重试。`;
  }
  return "本次模型执行失败。请检查 Provider 状态后重试。";
}
