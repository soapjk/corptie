// node --import tsx tests/tokenUsage.mjs — actual renderer with an isolated IPC fixture.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { renderer } from './visual/preview.mjs'

const item = { providerId:'codex-app-server', turns:1, measured:1, total:600, input:500, output:100,
  cacheRead:300, cacheWrite:80, thought:40 }
const gap = { providerId:'openclacky', turns:1, measured:0, total:null, input:null, output:null,
  cacheRead:null, cacheWrite:null, thought:null }
const sample = [[item,gap],[],[{ ...gap, providerId:'claude-sdk', measured:1, total:250, input:200, output:50 },
  { ...gap, providerId:'antigravity', measured:1, total:50 }]]
const requests = []
let release
const held = new Promise(resolve => { release = resolve })
const { open } = await renderer()
const browser = await chromium.launch({ channel:process.platform === 'win32' ? 'msedge' : 'chrome', headless:true,
  args:['--use-mock-keychain','--password-store=basic','--disable-background-networking'] })
try {
  const { p, errors } = await open(browser, { height:1040, multi:true, tokenUsage:async (days, scope) => {
    requests.push([days, scope])
    if (days === 30) await held
    const buckets = (days === 1 ? sample : [[item]]).map((engines, i) => ({
      startMs:Date.UTC(2026,11,25,16+i), label:days === 1 ? '0'+i+':00' : '12/26', engines
    }))
    return { days, buckets, asOfMs:Date.UTC(2026,11,25,18,25), sinceMs:Date.UTC(2026,11,24,16),
      timeZone:'Asia/Shanghai', status:days === 30 ? 'rangeTooLarge' : 'ready' }
  } })
  const click = name => p.getByRole('button',{name,exact:true}).click()
  await click('我的账号')
  await click('执行引擎')
  const picker = p.locator('.engine-header .device-trigger')
  await picker.waitFor()
  const handle = await picker.elementHandle()
  const rect = await picker.boundingBox()
  // With multiple granted targets no device is selected implicitly.
  assert.equal(await picker.textContent(), '选择设备')
  await click('目标设备')
  await p.locator('.device-picker').getByRole('button',{name:/示例设备/}).click()
  await click('用量统计')
  const report = p.locator('.usage-report')
  await report.waitFor()
  assert.equal(await picker.evaluate((el, original) => el === original, handle), true)
  assert.deepEqual(await picker.boundingBox(),rect)
  const values = () => p.locator('.usage-metric strong').allTextContents()
  assert.deepEqual(await values(),['900Token','—','—'])
  assert.equal(await report.getByText('未回报',{exact:true}).count(),1)
  if (process.env.CORPTIE_USAGE_PREVIEW) {
    await p.mouse.move(0,0)
    await p.locator('.engine-settings').screenshot({path:process.env.CORPTIE_USAGE_PREVIEW,animations:'disabled'})
  }
  await p.locator('.usage-slot').first().click()
  assert.deepEqual(await values(),['600Token','500','100'])
  await click('缓存明细')
  assert.deepEqual(await p.locator('.usage-breakout b').allTextContents(),['300','80','120'])
  await click('推理明细')
  assert.deepEqual(await p.locator('.usage-breakout b').allTextContents(),['40','60'])
  assert.equal(await p.locator('.usage-heading h2').textContent(),'每小时输出')
  await click('明细')
  await p.locator('.usage-details button').nth(1).click()
  assert.deepEqual(await values(),['—','—','—'])
  await click('全部时段')
  await click('趋势')
  assert.deepEqual(requests.map(r => r[0]),[1])
  await click('近 30 天')
  await click('近 7 天')
  await p.locator('.usage-single').waitFor()
  release()
  await p.emulateMedia({colorScheme:'dark'})
  await p.setViewportSize({width:820,height:620})
  await p.locator('.usage-single').getByText('每轮平均 ≈ 600 Token').waitFor()
  assert.equal(await report.evaluate(el => el.scrollWidth <= el.clientWidth + 1),true)
  await click('目标设备')
  await p.getByRole('button',{name:/测试离线设备/}).click()
  await p.getByText('设备未连接，连接恢复后将自动更新').waitFor()
  assert.equal(await report.count(),0)
  assert.deepEqual(requests.map(r => r[0]),[1,30,7])
  await click('执行引擎')
  await click('用量统计')
  assert.equal(await picker.evaluate((el, original) => el === original, handle),true)
  assert.equal(await picker.textContent(),'测试离线设备')
  assert.deepEqual(errors,[])
  console.log('Usage desktop interactions passed. Periods requested:',requests.map(r => r[0]))
} finally {
  release()
  await browser.close()
}
