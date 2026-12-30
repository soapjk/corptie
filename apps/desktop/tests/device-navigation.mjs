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
  const owned = ['.navigation-bar', '.rail', '.window-device .device-trigger', '.sidebar-toggle',
    '.sidebar-header', '.sidebar-search input', '.boundary .separator', '.view-mode']
  const nodes = await p.evaluateHandle(selectors => selectors.map(s => document.querySelector(s)), owned)
  const layout = () => p.evaluate(selectors => selectors.map(s => {
    const { x, y, width, height } = document.querySelector(s).getBoundingClientRect()
    return [x,y,width,height]
  }), owned.slice(0,4))
  const initial = await layout()
  const message = p.getByRole('textbox', { name:'消息', exact:true })
  await message.fill('保留跨页草稿')
  const search = p.locator('.sidebar-search input')
  let settingsVisited = false
  for (const tab of ['自动化', 'Worktree', '资源管理', '设置', '工作台', '设置', '资源管理']) {
    await tabButton(tab).click()
    await p.waitForFunction(() => document.querySelectorAll('.page:not([hidden])').length === 1)
    assert.equal(await p.getByRole('button', { name:'筛选设备', exact:true }).count(), 1)
    assert.ok(await nodes.evaluate((saved, selectors) => saved.every((el,i) =>
      el?.isConnected && el === document.querySelector(selectors[i])), owned), tab)
    assert.deepEqual(await layout(), initial, tab)
    if (tab === '工作台') assert.equal(await message.inputValue(), '保留跨页草稿')
    if (tab === '设置') {
      if (settingsVisited) assert.equal(await search.inputValue(), '外观')
      else { await search.fill('外观'); settingsVisited = true }
      await click('外观')
    } else if (tab === '资源管理') assert.equal(await search.inputValue(), '')
    else if (tab === '自动化' || tab === 'Worktree') await p.locator('.manage:visible .nav-row').first().waitFor()
  }
  const rows = p.locator('.page:not([hidden]) .catalog-row')
  await rows.nth(3).waitFor()
  const title = '会话阅读位置与分栏交互'
  const copies = rows.filter({ hasText: title })
  assert.deepEqual((await rows.locator('strong').allTextContents()).sort(), [title, title, '交互稿.html', '交互稿.html'].sort())
  assert.equal(await copies.count(), 2)
  await click('卡片')
  await p.locator('.resource-catalog.cards').waitFor()
  await copies.first().click()
  const heading = p.locator('.manage:visible main h1').filter({ hasText: title })
  await heading.waitFor()
  const first = await heading.textContent()
  await p.locator('.page:not([hidden]) .document-row').filter({ hasText:title }).nth(1).click()
  await p.waitForFunction(({ prior, title }) => {
    const text = document.querySelector('.page:not([hidden]) .manage main h1')?.textContent
    return text?.includes(title) && text !== prior
  }, { prior:first, title })
  const second = await heading.textContent()
  assert.deepEqual([first, second].sort(), [title, '第二台 · ' + title].sort())
  await click('返回资源列表')
  await p.locator('.resource-catalog.cards').waitFor()
  await click('列表')
  await selector.click()
  await click('仅选择另一台开发机')
  await click('完成')
  await p.waitForFunction(() => document.querySelectorAll('.page:not([hidden]) .catalog-row').length === 2)
  assert.equal(await copies.count(), 1)
  await copies.first().click()
  await heading.filter({ hasText: '第二台 · ' }).waitFor()
  await tabButton('Worktree').click()
  await tabButton('资源管理').click()
  await heading.filter({ hasText: '第二台 · ' }).waitFor()
  await p.setViewportSize({width:820,height:540})
  await tabButton('Worktree').click()
  await p.locator('.page:not([hidden]) .tree-rows button').filter({hasText:'feature/sidebar'}).click()
  await p.locator('.branch-detail:visible').waitFor()
  await click('返回工作树列表')
  await p.locator('.tree-rows:visible').waitFor()
  const grip = p.getByRole('separator')
  const bounds = await grip.boundingBox()
  await p.mouse.move(bounds.x + bounds.width / 2, 160)
  await p.mouse.down()
  await p.mouse.move(40, 160, {steps:4})
  await p.mouse.up()
  await p.waitForFunction(() => document.querySelector('[role=separator]')?.getAttribute('aria-valuenow') === '312')
  await grip.press('ArrowRight')
  assert.equal(await grip.getAttribute('aria-valuenow'), '328')
  await click('隐藏侧栏')
  const compact = await layout()
  let current = 'Worktree'
  for (const next of ['自动化','设置','工作台','资源管理','Worktree']) {
    await click('切换页面 · ' + current)
    await p.locator('.toolbar-popup').getByRole('button', {name:next,exact:true}).click()
    await p.getByRole('button',{ name:'切换页面 · ' + next }).waitFor()
    assert.deepEqual(await layout(), compact, next)
    assert.ok(await nodes.evaluate(saved => saved[2] === document.querySelector('.device-trigger')))
    assert.equal(await p.locator('.page:not([hidden]) main').evaluate(el => el.scrollWidth - el.clientWidth), 0)
    current = next
  }
  await click('显示侧栏')
  assert.equal(await grip.getAttribute('aria-valuenow'), '328')
  await selector.click()
  await click('管理设备')
  await p.locator('.page:not([hidden]) main h1').filter({hasText:'设备接入'}).waitFor()
  assert.equal(await search.inputValue(),'')
  assert.deepEqual(errors, [])
  console.log('Device navigation, picker identity, same resource ID and filtered route passed')
} finally {
  await browser.close()
}
