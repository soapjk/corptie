const labels: Record<string,string> = { active: '启用中', ready: '就绪', available: '可用', disabled: '未启用',
  unavailable: '不可用', failed: '执行失败', running: '执行中', completed: '已完成', error: '异常', cancelled: '已取消',
  expired: '已过期', claimed: '准备执行', queued: '排队中', succeeded: '成功', pending: '等待中', skipped: '已跳过',
  delivered: '已交付', approved: '已批准', draft: '草稿', kept: '已保留', archived: '已归档', missing: '不可用',
  integrated: '已合并', blocked: '已阻止', conflicted: '存在冲突', needs_review: '待检查', succeeded_with_warnings: '完成，有警告',
  paused_user:'已手动暂停', paused_budget:'因验证预算暂停', waiting_user:'等待用户', waiting_dependency:'等待依赖任务',
  idle:'空闲', waiting:'等待中', needs_attention:'需要处理', paused:'已暂停', done:'已结束', stopped:'已停止',
  processing:'处理中', processed:'已处理', ignored:'已忽略', withdrawn:'已撤回', revoked:'已撤销', sent:'已发送',
  notification:'通知', acknowledgement:'回执', action_required:'需要操作', response_required:'需要回复',
  code:'代码集成', artifacts:'交付物', cleanup:'清理', not_applicable:'不适用', verified:'已验证', passed:'通过',
  pending_verification:'等待验证', pending_acceptance:'等待验收', stale:'已失效', budget:'验证额度不足', user:'用户手动暂停',
  budget_exhausted:'验证额度已用完', exhausted:'额度已用完', unclaimed:'待领取', received:'已收到', closed:'已关闭' }
export function label(status?: string | null) {
  if (!status) return ''
  return Object.hasOwn(labels,status) ? labels[status] : status
}
