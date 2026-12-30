import { uiText } from '../../../bridge/locale'
import { isActivity, isStreamingStatus, type Message } from '../../../bridge/api'

const commands = new Set(['bash', 'shell', 'shell_command', 'terminal', 'exec_command'])
const executable = /^(git|swift|xcodebuild|npm|pnpm|cargo|rg|grep|sed|cat|head|tail|find|ls|node|python3|pytest|pwd)$/
const actions = /^(status|log|diff|show|build|check|test|run|package|build-for-testing)$/
const business = new Map(Object.entries({
  corptie_session_get_bound: uiText('查询会话', "Look up session"), corptie_session_get: uiText('查询会话', "Look up session"), corptie_project_list: uiText('查询项目', "Look up project"),
  corptie_project_get: uiText('查询项目', "Look up project"), corptie_tool_domain_load: uiText('加载工具', "Load tools"), corptie_tool_catalog_search: uiText('查找工具', "Find tools"),
  corptie_project_code_read: uiText('读取代码', "Read code"), corptie_project_code_search: uiText('搜索代码', "Search code"),
  corptie_execution_checklist_manage: uiText('检查执行清单', "Check execution checklist"), corptie_verification: uiText('运行验证', "Run verification"), run_tests: uiText('运行验证', "Run verification")
}))

function localName(row: Message) {
  return row.tool?.name.split(/\.|__/).at(-1)?.toLowerCase() ?? ''
}
export function command(row: Message) {
  return row.type === 'commandExecution' || commands.has(localName(row))
}
function fields(text: string): Record<string, string> {
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      return Object.fromEntries(Object.entries(parsed).filter(([,v]) => typeof v === 'string')) as Record<string, string>
    } catch { /* A truncated preview is not a source of argument fields. */ }
  }
  return {}
}
function filename(path?: string) {
  const name = path?.split(/[\\/]/).at(-1)
  return name && /^[\p{L}\p{N} ._-]{1,100}$/u.test(name) ? name : undefined
}
function identifier(text?: string) {
  return text && !text.includes('//') && !/^(sk-|ghp_|github_pat_|xoxb-|AKIA)/.test(text) && /^[\p{L}/][\p{L}\p{N}_.:/-]{0,47}$/u.test(text) ? text : undefined
}
export type ActionLabel = { icon: 'terminal' | 'file' | 'search' | 'tool' | 'edit' | 'analysis'
  verb: string; target?: string }

// Never use an arbitrary command line, result or JSON blob as a row title.
export function actionLabel(row: Message, ordinal?: number): ActionLabel {
  if (row.type === 'contextCompaction') return { icon: 'analysis', verb: '上下文压缩' }
  const raw = row.tool?.input ?? (row.type === 'commandExecution' && row.text.startsWith('$ ')
    ? row.text.slice(2, 514).split('\n', 1)[0] : '')
  const input = fields(raw)
  const tool = localName(row)
  if (command(row)) {
    const words = (input.command || input.cmd || raw).slice(0, 512).trim().split(/\s+/)
    const name = words[0].split('/').at(-1) ?? ''
    if (name === 'rg' || name === 'grep') {
      const term = words.slice(1).find(w => !['-n','-i','-l','-F','-e','--fixed-strings','--line-number','--'].includes(w))
      const target = identifier(term?.replace(/^['"]|['"]$/g, ''))
      if (target) return { icon: 'search', verb: uiText('搜索', "Search"), target }
    }
    if (/^(cat|head|tail|sed)$/.test(name)) {
      const boundary = words.findIndex(w => /[;|&<>]/.test(w))
      const last = words[boundary < 0 ? words.length - 1 : boundary - 1]
      const target = filename(last?.replace(/^['"]|['"]$/g, ''))
      if (target?.includes('.')) return { icon: 'file', verb: uiText('读取', "Read"), target }
    }
    if (!executable.test(name)) return { icon: 'terminal', verb: ordinal ? uiText('命令 ', "Command ") + ordinal : uiText('命令', "Command") }
    const op = actions.test(words[1]) ? ' ' + words[1] : ''
    const suffix = name === 'git' && op === ' status' && words[2] === '--short' ? ' --short' : ''
    return { icon: 'terminal', verb: '', target: name + op + suffix }
  }
  if (row.type === 'reasoning') return { icon: 'analysis', verb: uiText('分析', "Analysis") }
  if (row.type === 'webSearch' || ['grep','search','web_search','glob','corptie_project_code_search'].includes(tool))
    return { icon: 'search', verb: uiText('搜索', "Search"), target: identifier(input.query || input.pattern) }
  if (['read','read_file','corptie_project_code_read'].includes(tool))
    return { icon: 'file', verb: uiText('读取', "Read"), target: filename(input.file_path || input.path || raw) }
  if (row.type === 'fileChange' || ['apply_patch','edit','write','edit_file','write_file'].includes(tool))
    return { icon: 'edit', verb: uiText('修改文件', "Edit file"), target: filename(input.file_path || input.path || raw) }
  const key = tool === 'corptie_tool_call' ? input.tool ?? '' : tool
  return { icon: 'tool', verb: business.get(key) ??
    (/^[\p{L}\p{N}_-]{1,64}$/u.test(key) ? uiText('调用 ', "Call ") + key.replace(/^corptie_/, '').replaceAll('_', ' ') : uiText('调用工具', "Call tool")) }
}

export function stepState(row: Message, live: boolean) {
  const status = row.tool?.status ?? row.status
  if (status === 'failed' || status === 'error') return uiText('失败', "Failed")
  if (status === 'cancelled' || status === 'stopped' || status === 'interrupted') return uiText('已停止', "Stopped")
  return live && isStreamingStatus(status) ? uiText('执行中', "Running") : ''
}

type Heading = { kind: 'heading'; icon: 'tool' | 'terminal' | 'history' | 'analysis'; key: string; source: string; open: boolean; title: string; failed: boolean }
type Action = { kind: 'action'; key: string; source: string; open: boolean; row: Message; nested: boolean; ordinal?: number; live: boolean }
export type ActivityRow = Heading | Action | { kind: 'time'; key: string; source: string; start: number }
  | { kind: 'message'; key: string; source: string; row: Message }

export function seconds(ms: number) {
  if (ms < 1000) return ms + ' ms'
  return (Math.round(ms / 100) / 10) + uiText(' 秒', " s")
}
export function elapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  return (s >= 60 ? Math.floor(s / 60) + uiText(' 分 ', " min ") : '') + s % 60 + uiText(' 秒', " s")
}

const finished = new Map(Object.entries({ succeeded:uiText('已完成', "Completed"), completed:uiText('已完成', "Completed"), complete:uiText('已完成', "Completed"),
  failed:uiText('处理失败', "Failed"), error:uiText('处理失败', "Failed"), stopped:uiText('已停止处理', "Stopped processing"), interrupted:uiText('已停止处理', "Stopped processing"), cancelled:uiText('已停止处理', "Stopped processing") }))

// Keep one Virtuoso item per visible line. Input/output stay on their source message.
// Search can open the path to a hit without changing any other disclosure.
export function activityRows(items: Message[], active: string | null, choices: ReadonlyMap<string, boolean>, jump?: string) {
  const rows: ActivityRow[] = []
  const message = (row: Message) => rows.push({ kind:'message', key:'message/'+row.id, source:row.id, row })
  const opened = (key: string, suggested: boolean) => choices.get(key) ?? suggested
  for (let i=0; i<items.length;) {
    const first = items[i]
    if (!isActivity(first)) { message(first); i++; continue }
    const tid = first.turnId
    const start = i
    let hit = false, calls = 0, terminal: string | undefined
    let execution = first.executionTurn
    do {
      const row = items[i++]
      if (row.id === jump) hit = true
      if (row.type !== 'agentMessage' && row.type !== 'reasoning' && row.type !== 'contextCompaction') calls++
      if (tid && row.executionTurn?.turnId === tid) execution = row.executionTurn
      terminal = finished.get(row.turnStatus ?? '') ?? terminal
    } while (tid && i<items.length && items[i].turnId === tid && isActivity(items[i]))
    const next = items[i]
    const answer = tid && next?.turnId === tid && next.type === 'agentMessage' && next.presentationRole === 'final_answer'
      ? next : undefined
    if (answer?.executionTurn && answer.executionTurn.turnId === tid) execution = answer.executionTurn
    if (execution?.turnId !== tid) execution = undefined
    const current = !!tid && active === tid
    const outcome = !tid || current ? undefined : finished.get(execution?.status ?? '') ?? terminal ??
      (answer && !isStreamingStatus(answer.status) ? uiText('已完成', "Completed") : undefined)
    const live = current || (!outcome && !active && !!tid && isStreamingStatus(execution?.status ?? first.turnStatus))
    const started = Date.parse(execution?.startedAt ?? first.createdAt ?? '')
    if (outcome) {
      const key = 'history/'+first.id
      const open = opened(key, hit)
      const ended = Date.parse(execution?.endedAt ?? '')
      const duration = execution?.startedAt && ended >= started ? elapsed(ended - started) : ''
      const title = [outcome, duration, calls ? calls+uiText(' 次调用', calls===1 ? ' call' : ' calls') : ''].filter(Boolean).join(' · ')
      rows.push({ kind:'heading', icon:'history', key, source:first.id, open, title, failed:outcome===uiText('处理失败', "Failed") })
      if (!open) continue
    } else if (live && Number.isFinite(started)) {
      rows.push({ kind:'time', key:'time/'+first.id, source:first.id, start:started })
    }
    for (let j=start; j<i;) {
      if (items[j].type === 'agentMessage') { message(items[j++]); continue }
      if (items[j].type === 'contextCompaction') {
        const row = items[j++], key = 'context/' + row.id
        rows.push({ kind:'action', key, source:row.id, row, live, nested:false,
          open: !!row.text && opened(key, row.id === jump) })
        continue
      }
      const from=j
      let count=0, onlyCommands=true, failed=false, stopped=false, show=false, running=0
      do {
        const row=items[j++]
        if (row.type !== 'reasoning') { count++; onlyCommands &&= command(row) }
        const status=stepState(row,live)
        if (status===uiText('执行中', "Running") && row.type !== 'reasoning') running=count
        if (status===uiText('失败', "Failed")) failed=true
        if (status===uiText('已停止', "Stopped")) stopped=true
        if (row.id===jump) show=true
      } while (j<i && items[j].type !== 'agentMessage' && items[j].type !== 'contextCompaction')
      const nested=j-from>1
      if (nested) {
        const key='group/'+items[from].id, open=opened(key,show)
        const icon = count === 0 ? 'analysis' : onlyCommands ? 'terminal' : 'tool'
        const base = count === 0 ? uiText('分析过程', "Analysis") : onlyCommands
          ? (running ? uiText('正在运行第 ', "Running command ") + running + uiText(' 条命令', "") : uiText('已运行 ', "Ran ") + count + uiText(' 条命令', count===1 ? " command" : " commands"))
          : (running ? uiText('正在调用工具 ', "Calling tools ") : uiText('已调用工具 ', "Used tools ")) + count + uiText(' 次', count===1 ? " time" : " times")
        const title = base + (failed ? uiText(' · 有调用失败', " · Some calls failed") : stopped ? uiText(' · 已停止', " · Stopped") : '')
        rows.push({ kind:'heading', icon, key, source:items[from].id, open, title, failed })
        if (!open) continue
      }
      for(let n=from;n<j;n++){
        const row=items[n], key='call/'+row.id
        rows.push({ kind:'action', key, source:row.id, row, live, nested,
          ordinal: nested ? n-from+1 : undefined, open:opened(key, row.id === jump && !!jump) })
      }
    }
  }
  return rows
}
