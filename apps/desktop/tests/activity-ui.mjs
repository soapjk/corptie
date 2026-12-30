// From apps/desktop: node --import tsx tests/activity-ui.mjs
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { renderer } from './visual/preview.mjs'

const { open } = await renderer()
const browser = await chromium.launch({channel:process.platform === 'win32' ? 'msedge' : 'chrome',
  headless:true, args:['--use-mock-keychain','--password-store=basic','--disable-background-networking']})
const inputs = ["rg -n 'deleteSession' Sources", "sed -n '38,42p' Sources/SessionMenu.swift", 'cat Sources/SessionStore.swift',
  'rg -n canDelete Sources', 'head -n 30 Sources/SessionActions.swift', 'git status --short', 'git diff',
  'rg -n isRunning Sources', 'cat Sources/SessionPolicy.swift', 'swift test', 'rg -n archiveSession Sources', 'git status --short']
const commands = inputs.map((input,i) => ({ id:'cmd-'+i, turnId:'t', type:'commandExecution', text:'',
  tool:{name:'Bash', status:'completed', input, result:'guard !session.isRunning else { return }\ntry store.deleteSession(session.id)',
    durationMs:320, exitCode:0} }))
const note = {id:'note',type:'agentMessage',presentationRole:'commentary',turnId:'t',
  text:'我先检查删除菜单和会话状态，看看哪个条件挡住了操作。'}
const compact = {id:'compact',type:'contextCompaction',turnId:'t',text:'',status:'completed',durationMs:32812}
const answer = { ...note, id:'answer', presentationRole:'final_answer', text:'会话仍在执行时，删除菜单会禁用。停止执行后就可以删除。',
  executionTurn:{ turnId:'t',status:'succeeded',startedAt:'2026-01-01T00:00:00Z',endedAt:'2026-01-01T00:01:24Z' } }
try {
  for (const dark of [false,true]) {
    const { p, errors } = await open(browser,{dark, width:dark ? 560 : 1280, height:950, floating:dark,
      conversation:{active:null, live:true, before:null, items:[compact,note,...commands,answer]}})
    const summary = p.locator('.activity-toggle').filter({hasText:'已完成 · 1 分 24 秒'})
    const group = p.locator('.activity-toggle').filter({hasText:'已运行 12 条命令'})
    const row = id => p.locator('[data-message="cmd-'+id+'"]')
    await summary.waitFor()
    assert.equal(await group.count(), 0)
    await summary.press('Enter')
    const context = p.locator('[data-message="compact"]')
    await context.getByText('上下文压缩 · 32.8 秒').waitFor()
    assert.equal(await context.locator('button, [aria-expanded], .activity-detail').count(), 0)
    assert.match(await summary.innerText(), /12 次调用/)
    await group.click()
    await row(11).waitFor()
    assert.equal(await p.locator('.activity-content.nested').count(), 12)
    assert.equal(await p.locator('.activity-detail').count(), 0)
    const bounds = await row(0).boundingBox()
    assert.equal(bounds.height, 26)
    const button = row(1).locator('button.activity-toggle')
    await button.press('Space')
    await row(1).getByRole('button',{name:'复制输出'}).waitFor()
    assert.equal(await row(1).locator('pre').first().textContent(), inputs[1])
    assert.equal(await p.locator('.activity-detail').count(), 1)
    assert.ok(await p.locator('.activity-line').evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth + 1)))
    if (process.env.CORPTIE_WINDOWS_ACTION_PREVIEW && !dark)
      await p.locator('.history').screenshot({path:process.env.CORPTIE_WINDOWS_ACTION_PREVIEW})
    await row(1).locator('pre').first().press('Escape')
    assert.equal(await button.getAttribute('aria-expanded'), 'false')
    assert.ok(await button.evaluate(b => b === document.activeElement))
    await summary.click()
    await group.waitFor({state:'hidden'})
    await p.locator('[data-message="answer"]').waitFor()
    assert.deepEqual(errors, [])
    console.log('PROCESS_WINDOWS',dark ? 'dark floating' : 'light main','12 rows at',bounds.height,'px')
    await p.close()
  }
} finally { await browser.close() }
