import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message } from '../src/bridge/api'
import { initial, project } from '../src/client/session'
import { actionLabel, activityRows, stepState } from '../src/renderer/features/conversation/activity'

const note: Message = { id:'note', type:'agentMessage', presentationRole:'commentary', text:'检查菜单', turnId:'t',
  createdAt:'2026-01-01T00:00:00Z' }
const commands: Message[] = Array.from({ length:12 }, (_,i) => ({
  id:'cmd-'+i, type:'commandExecution', turnId:'t', text:'',
  tool:{ name:'Bash', status:'completed', input:'git status --short', result:'done', durationMs:320, exitCode:0 }
}))
const answer: Message = { ...note, id:'done', presentationRole:'final_answer', text:'结果',
  executionTurn:{ turnId:'t', status:'succeeded', startedAt:note.createdAt, endedAt:'2026-01-01T00:01:24Z' } }

test('compaction separates neighboring commands and cannot open as a tool, including a search hit', () => {
  const compact = { id:'c', type:'contextCompaction', turnId:'t', status:'completed', durationMs:32812, text:'' }
  const snapshot = project(initial('s'), { type:'snapshot', sessionId:'s', revision:'1',
    snapshot:{ items:[compact], execution:{ activeTurnId:'t', turns:[{ turnId:'t', status:'running' }] } } })
  assert.equal(snapshot.rows.get('c')?.durationMs, 32812)
  const feed = [commands[0], compact, commands[1]]
  const live = activityRows(feed, 't', new Map([['context/c', true]]), 'c')
  assert.deepEqual(live.map(row => row.key), ['call/cmd-0', 'context/c', 'call/cmd-1'])
  assert.ok(live[1].kind === 'action' && !live[1].open)
  assert.equal(actionLabel(compact).verb, '上下文压缩')
  const history = activityRows([...feed, answer], null, new Map(), 'c')
  assert.ok(history[0].kind === 'heading' && history[0].title.endsWith('2 次调用'))
  assert.ok(history[2].kind === 'action' && !history[2].open)
})

test('one summary for twelve commands and independent per-call disclosures', () => {
  const feed = [note, ...commands, {...note,id:'second'}, {...commands[0],id:'last'}]
  const rows = activityRows(feed, 't', new Map())
  assert.deepEqual(rows.map(r => r.key), ['time/note', 'message/note','group/cmd-0','message/second','call/last'])
  assert.equal(rows[2].kind === 'heading' && rows[2].title, '已运行 12 条命令')
  const open = activityRows(feed,'t',new Map([['group/cmd-0',true],['call/cmd-4',true],['call/cmd-7',true]]))
  assert.equal(open.filter(r => r.kind === 'action' && r.nested).length, 12)
  assert.deepEqual(open.filter(r => r.kind === 'action' && r.open).map(r => r.source), ['cmd-4','cmd-7'])
})

test('completion folds commentary with tools, leaves final answer visible and permits search inside', () => {
  const feed = [note,...commands,answer]
  const rows = activityRows(feed, null, new Map([['group/cmd-0',true]]))
  assert.deepEqual(rows.map(r => r.key), ['history/note','message/done'])
  assert.equal(rows[0].kind === 'heading' && rows[0].title,'已完成 · 1 分 24 秒 · 12 次调用')
  const hit = activityRows(feed, null, new Map(), 'cmd-11')
  assert.ok(hit.some(r => r.key === 'message/note'))
  assert.deepEqual(hit.filter(r => r.kind === 'action' && r.open).map(r => r.source), ['cmd-11'])
  assert.equal(hit.at(-1)?.source, 'done')
})

test('stop without an answer closes the turn and preserves only public tool metrics', () => {
  const state = project(initial('s'), { type:'snapshot', sessionId:'s', revision:'1',
    snapshot:{ items:[note, { id:'cmd', type:'commandExecution', turnId:'t',
      toolExecution:{ schemaVersion:1, name:'Bash', status:'cancelled', durationMs:250, exitCode:130, secret:'private' }
    }], execution:{ activeTurnId:'t', turns:[{ turnId:'t', status:'running' }] } } })
  const next = project(state,{ type:'delta', sessionId:'s', baseRevision:'1', revision:'2',
    changes:[{revision:'2',ops:[{op:'turn.finish',turnId:'t',outcome:'stopped'}]}] })
  const rows = activityRows([...next.rows.values()],next.active,new Map())
  assert.equal(rows.length,1)
  assert.equal(rows[0].kind === 'heading' && rows[0].title,'已停止处理 · 1 次调用')
  assert.equal(next.rows.get('cmd')?.tool?.exitCode,130)
  assert.equal(next.rows.get('cmd')?.tool?.durationMs,250)
  assert.equal(JSON.stringify(next.rows.get('cmd')).includes('private'),false)
  assert.equal(state.rows.get('cmd')?.turnStatus,undefined)
})

test('never merge across turns, questions or formal messages', () => {
  const rows = activityRows([commands[0],{ ...note,options:[{id:'x',label:'接受'}] },commands[1],
    { ...commands[2], turnId:'other' },{ ...commands[3],turnId:undefined },{ ...commands[4],turnId:undefined }],null,new Map())
  assert.deepEqual(rows.map(r => r.kind),['action','message','action','action','action','action'])
  const failed = { ...commands[1], status:'failed', tool:undefined }
  const heading = activityRows([commands[0],failed], 't', new Map())[0]
  assert.ok(heading.kind === 'heading' && heading.failed)
  assert.equal(stepState(failed,false),'失败')
})

test('safe titles identify the action without exposing arguments or results', () => {
  const label = (input: string, name='Bash') => actionLabel({ ...commands[0],
    type:name === 'Bash' ? 'commandExecution' : 'mcpToolCall', tool:{ name, input, status:'completed' } }, 5)
  assert.deepEqual(label("rg -n 'deleteSession' Sources"), { icon:'search', verb:'搜索', target:'deleteSession' })
  assert.equal(label("sed -n '1,4p' /tmp/SessionMenu.swift").target,'SessionMenu.swift')
  assert.equal(label('git status --short').target,'git status --short')
  assert.equal(label('{"tool":"corptie_session_get","arguments":{"token":"private"}}','mcp__ctc__corptie_tool_call').verb,'查询会话')
  for (const text of ['rg sk-private', 'export TOKEN=private; git status', 'curl --password private', 'git -c token=private']) {
    assert.ok(!JSON.stringify(label(text)).includes('private'))
  }
})
