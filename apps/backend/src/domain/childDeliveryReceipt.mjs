export const DELIVERY_RECEIPT_MISSING = "CHILD_DELIVERY_RECEIPT_MISSING";

export function missingDeliveryReceipt(operation, detail) {
  const phase = {code:"源码交付", artifacts:"文件交付", cleanup:"资源清理"}[operation.phase] ?? operation.phase;
  return `${phase}作业 ${operation.operationId} 缺少完成回执。${detail ? detail + "。" : ""}请核对原作业和目标资源后继续处理。`;
}
