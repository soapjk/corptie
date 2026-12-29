import { strict as assert } from 'node:assert'
import { chromium } from 'playwright-core'
import { renderer } from './visual/preview.mjs'

const { open } = await renderer()
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome',
  headless: true, args: ['--use-mock-keychain','--password-store=basic','--disable-background-networking'] })
try {
  const { p, errors } = await open(browser, { twin: true })
  p.setDefaultTimeout(5500)
  const click = name => p.getByRole('button', { name, exact: true }).click()
  const tabButton = name => p.getByRole('navigation', { name: '主导航' }).getByRole('button', { name, exact: true })
  const selector = p.locator('.window-device .device-trigger')
  const node = await selector.elementHandle()
  const box = await selector.boundingBox()
  for (const tab of ['自动化', 'Worktree', '资源管理', '设置', '工作台', '资源管理']) {
    await tabButton(tab).click()
    await p.waitForFunction(() => document.querySelectorAll('.page:not([hidden])').length === 1)
    assert.equal(await p.getByRole('button', { name:'筛选设备', exact:true }).count(), 1)
    assert.ok(await node.evaluate(el => el.isConnected && el === document.querySelector('.window-device .device-trigger')))
    assert.deepEqual(await selector.boundingBox(), box)
    if (tab === '自动化' || tab === 'Worktree') await p.locator('.manage:visible .nav-row').first().waitFor()
  }
  const rows = p.locator('.page:not([hidden]) .document-row')
  await rows.nth(3).waitFor()
  const title = '会话阅读位置与分栏交互'
  const copies = rows.filter({ hasText: title })
  assert.deepEqual((await rows.locator('strong').allTextContents()).sort(), [title, title, '交互稿.html', '交互稿.html'].sort())
  assert.equal(await copies.count(), 2)
  await copies.first().click()
  const heading = p.locator('.manage:visible main h1').first()
  await heading.waitFor()
  const first = await heading.textContent()
  await copies.nth(1).click()
  await p.waitForFunction(prior => {
    const text = document.querySelector('.page:not([hidden]) .manage main h1')?.textContent
    return !!text && text !== prior
  }, first)
  const second = await heading.textContent()
  assert.deepEqual([first, second].sort(), [title, '第二台 · ' + title].sort())
  await selector.click()
  await click('仅选择另一台开发机')
  await click('完成')
  await p.waitForFunction(() => document.querySelectorAll('.page:not([hidden]) .document-row').length === 2)
  assert.equal(await copies.count(), 1)
  await copies.first().click()
  await heading.filter({ hasText: '第二台 · ' }).waitFor()
  await tabButton('Worktree').click()
  await tabButton('资源管理').click()
  await heading.filter({ hasText: '第二台 · ' }).waitFor()
  assert.deepEqual(errors, [])
  console.log('Device navigation, picker identity, same resource ID and filtered route passed')
} finally {
  await browser.close()
}
