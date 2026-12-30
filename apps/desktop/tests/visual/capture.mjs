import { createHash } from 'node:crypto'
import { strict as assert } from 'node:assert'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// One renderer frame per state. Crop that same frame for all visible controls,
// without scrolling them into view, moving focus or dismissing popovers.
export async function capture(page, out, name, label) {
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const png = (out || label) && await page.screenshot({ animations:'disabled', scale:'css',
    path: out ? join(out, name + '.png') : undefined })
  const details = await page.evaluate(async base64 => {
    const frame = new Image()
    if (base64) {
      frame.src = 'data:image/png;base64,' + base64
      await frame.decode()
    }
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    const controls = []
    const interactive = 'button,input,textarea,select,summary,a[href],audio[controls],[role=button],[role=menuitem],[role=switch],[role=separator]'
    for (const el of document.querySelectorAll(interactive)) {
      if (el.tabIndex < 0 && !el.matches(':disabled,[role=menuitem]')) continue
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.closest('[inert]')) continue
      const rect = el.getBoundingClientRect()
      const x = Math.max(0, Math.floor(rect.left))
      const y = Math.max(0, Math.floor(rect.top))
      const width = Math.min(innerWidth, Math.ceil(rect.right)) - x
      const height = Math.min(innerHeight, Math.ceil(rect.bottom)) - y
      if (width < 2 || height < 2) continue
      const top = document.elementFromPoint(x + width / 2, y + height / 2)
      if (!el.contains(top)) continue
      if (base64) {
        canvas.width = width
        canvas.height = height
        ctx.drawImage(frame, x, y, width, height, 0, 0, width, height)
      }
      const label = el.getAttribute('aria-label') || el.title || el.labels?.[0]?.firstChild?.textContent ||
        (el.tagName === 'SELECT' ? el.selectedOptions[0]?.text : el.innerText) || el.placeholder || el.tagName
      controls.push({ label: label.trim().slice(0,100), x, y, width, height,
        focused: el.matches(':focus-visible'), disabled: el.matches(':disabled'),
        pressed: el.getAttribute('aria-pressed'), pixels: base64 && canvas.toDataURL().split(',')[1] })
    }
    const overflow = [...document.querySelectorAll('.page:not([hidden]) header,.sidebar-header,.navigation-bar,.compact-tools,.rail,.manage main,.automation-row,.catalog-row,.branch-body,.thread-actions,.modal,.group,.panel-picker,.toolbar-popup,.session-item,.composer')]
      .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => el.className)
    return { width: innerWidth, height: innerHeight, controls, overflow: [...new Set(overflow)] }
  }, out ? png.toString('base64') : null)
  if (!out) return { name, ...details, label, frame: png }
  const dir = join(out, 'controls')
  await mkdir(dir, { recursive: true })
  for (const control of details.controls) {
    const data = Buffer.from(control.pixels, 'base64')
    delete control.pixels
    const file = createHash('sha256').update(data).digest('hex').slice(0,20) + '.png'
    control.file = 'controls/' + file
    await writeFile(join(dir, file), data, {flag: 'wx'}).catch(err => { if (err.code !== 'EEXIST') throw err })
  }
  await writeFile(join(out, name + '.json'), JSON.stringify(details))
  return { name, ...details }
}

// A contact sheet is for human review only. Keep originals at CSS resolution.
// Never compare or bless reference images across different operating systems.
export async function sheets(page, out, states, controls = false, overview) {
  const tiles = overview ? states : controls ? [...new Map(states.flatMap(s => s.controls.map(c =>
    [c.file, { label: c.label, path: c.file }]))).values()] :
    states.map(s => ({ label: s.name, path: s.name + '.png' }))
  const [w,h,cols,n] = overview ? [1336,856,2,tiles.length] : controls ? [222,62,5,70] : [420,275,3,9]
  for (let i = 0; i < tiles.length; i += n) {
    const rows = await Promise.all(tiles.slice(i,i+n).map(async tile =>
      ({ label: tile.label, data: (tile.frame ?? await readFile(join(out, tile.path))).toString('base64') })))
    const result = await page.evaluate(async ({w,h,cols,rows}) => {
      const canvas = document.createElement('canvas')
      canvas.width = w * Math.min(cols, rows.length)
      canvas.height = h * Math.ceil(rows.length / cols)
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#dfdfe0'
      ctx.fillRect(0,0,canvas.width,canvas.height)
      ctx.fillStyle = '#262628'
      ctx.font = w > 1000 ? '500 16px system-ui' : '12px system-ui'
      ctx.imageSmoothingQuality = 'high'
      for (const [i,row] of rows.entries()) {
        const x = i%cols*w + 5, y = Math.floor(i/cols)*h + 4
        const image = new Image()
        image.src = 'data:image/png;base64,' + row.data
        await image.decode()
        const scale = Math.min(1,(w-10)/image.width,(h-25)/image.height)
        const dx = w > 1000 ? (w-10-image.width*scale)/2 : 0
        const dy = w > 1000 ? (h-25-image.height*scale)/2 : 0
        ctx.drawImage(image,x+dx,y+dy,image.width*scale,image.height*scale)
        ctx.fillText(row.label.replace(/\s+/g,' ').slice(0,32),x,y+h-10,w-10)
      }
      return canvas.toDataURL().split(',')[1]
    }, {w,h,cols,rows})
    await writeFile(overview ?? join(out, (controls ? 'controls-' : 'views-') + (1+i/n) + '.png'), Buffer.from(result,'base64'))
  }
  return tiles.length
}

// The answer action uses the primary foreground/background pair. Sharing the
// secondary choice background used to hide the label in both appearances.
export async function checkAnswerAction(page) {
  const button = page.getByRole('button',{ name:'提交回答', exact:true })
  const colors = await button.evaluate(el => {
    const actual = getComputedStyle(el)
    const theme = getComputedStyle(document.documentElement)
    return { text:actual.color, background:actual.backgroundColor, canvas:theme.backgroundColor, ink:theme.color }
  })
  assert.equal(colors.background, colors.ink)
  assert.equal(colors.text, colors.canvas)
}
