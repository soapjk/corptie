import { uiText } from '../../bridge/locale'
const labels: Record<string,string> = { active: uiText('启用中', "Enabling"), ready: uiText('就绪', "Ready"), available: uiText('可用', "Available"), disabled: uiText('未启用', "Disabled"),
  unavailable: uiText('不可用', "Unavailable"), failed: uiText('执行失败', "Execution Failed"), running: uiText('执行中', "Running"), completed: uiText('已完成', "Completed"), error: uiText('异常', "Error"), cancelled: uiText('已取消', "Cancelled"),
  expired: uiText('已过期', "Expired"), claimed: uiText('准备执行', "Preparing execution"), queued: uiText('排队中', "Queued"), succeeded: uiText('成功', "Success"), pending: uiText('等待中', "Waiting"), skipped: uiText('已跳过', "Skipped"),
  delivered: uiText('已交付', "Delivered"), approved: uiText('已批准', "Approved"), draft: uiText('草稿', "Draft"), kept: uiText('已保留', "Kept"), archived: uiText('已归档', "Archived"), missing: uiText('不可用', "Unavailable"),
  integrated: uiText('已合并', "Merged"), blocked: uiText('已阻止', "Blocked"), conflicted: uiText('存在冲突', "Conflict"), needs_review: uiText('待检查', "Pending review"), succeeded_with_warnings: uiText('完成，有警告', "Completed with warnings"),
  paused_user:uiText('已手动暂停', "Paused manually"), paused_budget:uiText('因验证预算暂停', "Paused by verification budget"), waiting_user:uiText('等待用户', "Waiting for user"), waiting_dependency:uiText('等待依赖任务', "Waiting for dependencies"),
  idle:uiText('空闲', "Idle"), waiting:uiText('等待中', "Waiting"), needs_attention:uiText('需要处理', "Needs attention"), paused:uiText('已暂停', "Paused"), done:uiText('已结束', "Ended"), stopped:uiText('已停止', "Stopped"),
  processing:uiText('处理中', "Processing"), processed:uiText('已处理', "Handled"), ignored:uiText('已忽略', "Ignored"), withdrawn:uiText('已撤回', "Withdrawn"), revoked:uiText('已撤销', "Revoked"), sent:uiText('已发送', "Sent"),
  notification:uiText('通知', "Notifications"), acknowledgement:uiText('回执', "Receipt"), action_required:uiText('需要操作', "Action required"), response_required:uiText('需要回复', "Reply required"),
  code:uiText('代码集成', "Code integration"), artifacts:uiText('交付物', "Deliverables"), cleanup:uiText('清理', "Cleanup"), not_applicable:uiText('不适用', "Not applicable"), verified:uiText('已验证', "Verified"), passed:uiText('通过', "Passed"),
  pending_verification:uiText('等待验证', "Awaiting verification"), pending_acceptance:uiText('等待验收', "Awaiting acceptance"), stale:uiText('已失效', "Expired"), budget:uiText('验证额度不足', "Verification budget exhausted"), user:uiText('用户手动暂停', "Paused by user"),
  budget_exhausted:uiText('验证额度已用完', "Verification budget used up"), exhausted:uiText('额度已用完', "Budget exhausted"), unclaimed:uiText('待领取', "Unclaimed"), received:uiText('已收到', "Received"), closed:uiText('已关闭', "Disabled") }
export function label(status?: string | null) {
  if (!status) return ''
  return Object.hasOwn(labels,status) ? labels[status] : status
}
