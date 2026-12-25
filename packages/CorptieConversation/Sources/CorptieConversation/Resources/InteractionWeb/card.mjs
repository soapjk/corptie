import {html, render, nothing} from './lit.mjs'

const modes = {slider:'滑杆', segmented:'点选', grid:'宫格', stepper:'逐组计数'}
const blank = () => ({items:{},extras:{}})
const recorded = v => Object.keys(v.items).length > 0
function equal(a,b) {
  return (a.note || '') === (b.note || '') && ['items','extras'].every(group => {
    const first = a[group], second = b[group]
    return Object.keys(first).length === Object.keys(second).length &&
      Object.keys(first).every(key => first[key] === second[key])
  })
}

export function layout(spec,width,override,scale = 1) {
  const max = Math.max(...spec.items.map(i => i.target))
  const count = spec.items.length, room = width / scale
  const canGrid = room >= 296 && count >= 2
  const canSegment = max <= 5 && (max + 1) * 44 <= room
  const available = ['stepper','slider']
  if (canSegment) available.push('segmented')
  if (canGrid) available.push('grid')
  const preferred = override || spec.presentation
  let selected = max > 5 ? 'stepper' : count >= 7 ? canGrid ? 'grid' : 'stepper' :
    count > 3 ? canSegment ? 'segmented' : 'stepper' : 'slider'
  if (preferred === 'quickEntry') selected = canSegment ? 'segmented' : 'stepper'
  if (preferred === 'compact') selected = canGrid && count >= 6 ? 'grid' : 'stepper'
  if (available.includes(preferred)) selected = preferred
  const reason = modes[preferred] && preferred !== selected ? '当前空间或取值范围不适合'+modes[preferred]+'，已改用'+modes[selected] : ''
  return {selected,available,reason}
}

// requests are bound to one card by the host. Only the user gesture in submit() can send a message.
export class RecordController {
  constructor(request,changed) {
    this.request = request
    this.changed = changed
    this.values = blank()
    this.revision = '0'
    this.status = '正在读取记录…'
    this.loaded = false
    this.online = false
    this.edit = 0
    this.saved = 0
    this.writes = Promise.resolve()
    this.override = ''
  }
  get dirty() { return this.saved !== this.edit }
  get locked() { return !this.loaded || this.sending || !!this.pending || !!this.submitted || this.readOnly || !!this.conflict }
  show(status) { this.status = status; this.changed() }
  async open() {
    try {
      const local = await this.request({kind:'local'})
      this.override = local.override || ''
      if (local.draft) {
        this.staged = true
        this.revision = local.draft.revision
        this.values = local.draft.values
        this.pending = local.draft.pending
        this.edit++
        this.loaded = true
      }
      this.opened = true
      await this.refresh()
    } catch { this.show('无法读取本机记录，请检查设备存储。') }
  }
  async refresh() {
    if (!this.opened || this.reading || this.disposed) return
    this.reading = true
    try {
      const state = await this.request({kind:'read'})
      this.readOnly = state.canEdit === false
      this.online = true
      this.receive(state)
      if (this.pending && !this.submitted) {
        const result = await this.request({kind:'receipt',commandId:this.pending})
        if (result.messageId) this.accept(result.messageId)
        else if (result.rejected) {
          this.pending = null
          await this.stage()
          this.show(result.message || '提交未被受理，已保留记录')
        } else this.show('暂未取得受理凭据')
      } else if (this.dirty && !this.locked) void this.flush()
    } catch (e) { this.fail(e) }
    finally { this.reading = false }
  }
  receive(state) {
    if (this.disposed || !this.opened) return
    if (state.error) return this.fail({code:state.error})
    if (BigInt(state.revision) < BigInt(this.conflict?.revision ?? this.revision)) return
    if (this.submitted && !state.submittedMessageId) return
    if (state.submittedMessageId) {
      this.values = state.values
      this.revision = state.revision
      return this.accept(state.submittedMessageId)
    }
    this.loaded = true
    if (this.pending) return this.show('正在核对提交结果…')
    if (this.dirty) {
      if (state.revision === this.revision) return this.show('有待保存的修改')
      if (this.inflight && equal(state.values,this.inflight)) return
      if (!equal(state.values,this.values)) {
        this.conflict = state
        return this.show('另一台设备更新了记录，请选择要保留的版本。')
      }
    }
    this.conflict = null
    this.values = state.values
    this.revision = state.revision
    if (this.dirty) { this.saved = this.edit; void this.stage() }
    this.show(this.readOnly ? '只读' : state.revision === '0' ? '记录时不会发送消息' : '已保存')
  }
  resolve(local) {
    const other = this.conflict
    if (!other) return
    this.revision = other.revision
    this.conflict = null
    if (!local) {
      this.saved = this.edit
      this.values = other.values
      void this.stage()
      this.show('已采用最新记录')
    } else void this.flush()
  }
  change(group,key,value) {
    if (this.locked) return
    const next = {...this.values}
    if (group === 'note') next.note = value
    else {
      next[group] = {...this.values[group]}
      if (value == null) delete next[group][key]
      else next[group][key] = value
    }
    if (equal(next,this.values)) return
    this.values = next
    this.edit++
    this.show('正在保存…')
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.flush() },group === 'note' ? 800 : 250)
  }
  stage() {
    const draft = (this.pending || this.dirty) && !this.submitted ?
      {revision:this.revision,values:this.values,pending:this.pending || null} : null
    this.staged = Boolean(draft)
    const event = {kind:'stage',draft,override:this.override}
    this.writes = this.writes.then(() => this.request(event)).then(() => true,() => {
      this.show('本机保存失败，请检查存储空间。')
      return false
    })
    return this.writes
  }
  flush() {
    clearTimeout(this.timer)
    if (this.flushing) return this.flushing
    this.flushing = this.save().finally(() => {
      this.flushing = null
      if (this.dirty && !this.locked && this.online && this.edit !== this.lastAttempt)
        void this.flush()
    })
    return this.flushing
  }
  async save() {
    if (!this.dirty || this.locked) return
    const generation = this.lastAttempt = this.edit
    const values = this.values
    const stored = await this.stage()
    if (!this.online) {
      if (stored) this.show('仅保存在本机')
      return
    }
    if (this.locked || this.disposed || this.edit !== generation) return
    this.inflight = values
    try {
      const state = await this.request({kind:'save',expectedRevision:this.revision,values})
      if (this.submitted || this.conflict || this.readOnly || BigInt(state.revision) < BigInt(this.revision)) return
      this.revision = state.revision
      this.saved = generation
      if (!this.dirty) this.values = state.values
      if (await this.stage() && !this.submitted) this.show(this.dirty ? '正在保存…' : '已保存')
    } catch (e) { this.fail(e) }
    finally { this.inflight = null }
  }
  async submit() {
    if (this.locked || !this.online || !recorded(this.values)) return
    clearTimeout(this.timer)
    this.sending = true
    this.show('正在提交…')
    await this.flushing
    if (this.disposed || this.conflict || this.submitted || !this.online || this.readOnly) {
      this.sending = false
      this.changed()
      return
    }
    // A local WKWebView may have an opaque origin. getRandomValues also works there.
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 15) | 64
    bytes[8] = (bytes[8] & 63) | 128
    this.pending = Array.from(bytes,(b,i)=>([4,6,8,10].includes(i)?'-':'')+b.toString(16).padStart(2,'0')).join('')
    if (!await this.stage()) {
      this.pending = null
      this.sending = false
      this.changed()
      return
    }
    try {
      const reply = await this.request({kind:'submit',commandId:this.pending,expectedRevision:this.revision,values:this.values})
      this.accept(reply.messageId)
    } catch (e) {
      if (e.rejected) {
        this.pending = null
        await this.stage()
      }
      this.fail(e)
    } finally { this.sending = false; this.changed() }
  }
  accept(id) {
    this.pending = null
    this.conflict = null
    this.submitted = id
    this.saved = this.edit
    clearTimeout(this.timer)
    if (this.staged) void this.stage()
    this.show(recorded(this.values) ? '已提交 · 投递状态见会话' : '记录已移除')
  }
  offline() {
    this.online = false
    if (this.submitted || this.readOnly) return
    this.show(this.pending ? '正在核对提交结果…' : this.dirty ? '离线 · 等待同步' : '连接已断开')
  }
  fail(e) {
    if (['ACCESS_DENIED','SOURCE_CHANGED','SOURCE_REMOVED','SESSION_NOT_FOUND','SESSION_NOT_AVAILABLE','INVALID_CREDENTIAL'].includes(e.code)) {
      this.values = blank()
      this.loaded = false
      this.readOnly = true
      this.pending = null
      this.conflict = null
      this.saved = this.edit
      void this.stage()
      return this.show(e.message || '原计划已变化或不可访问')
    }
    if (['REVISION_CONFLICT','ALREADY_SUBMITTED'].includes(e.code)) { void this.refresh(); return }
    if (this.pending) {
      if (e.code === 'OFFLINE') return this.offline()
      this.show(this.reading ? '暂未取得受理凭据' : '正在核对提交结果…')
      if (!this.reading && this.online) void this.refresh()
      return
    }
    if (e.code === 'OFFLINE') return this.offline()
    this.show(e.message || '保存失败，修改仍保留在本机')
  }
  dispose() {
    clearTimeout(this.timer)
    if (this.dirty && !this.pending && (!this.flushing || this.lastAttempt !== this.edit)) void this.stage()
    this.disposed = true
    this.changed = () => {}
  }
}

const styles = `
:host{display:block;color:inherit;font:inherit;min-width:0;--hair:color-mix(in srgb,currentColor 14%,transparent);--wash:color-mix(in srgb,currentColor 5%,transparent);--dim:color-mix(in srgb,currentColor 65%,transparent);--green:light-dark(#157846,#52cf94);color-scheme:inherit}
*{box-sizing:border-box}section{container-type:inline-size;border:1px solid var(--hair);border-radius:14px;padding:12px;line-height:1.4;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
header,footer,.line,.controls,.between{display:flex;align-items:center;gap:6px;min-width:0}header,footer,.between{justify-content:space-between}header,footer{flex-wrap:wrap}
h3,h4{margin:0;font-size:1em;font-weight:600}h3{flex:1 1 6em;font-size:1.06em}p{margin:4px 0}small,.quiet{font-size:.84em;color:var(--dim)}.rows{margin:8px 0}.row{padding:9px 0;border-top:1px solid var(--hair)}
button,textarea{font:inherit;color:inherit;outline:0;min-width:0}button{cursor:pointer;background:var(--wash);border:1px solid transparent;padding:5px 9px;border-radius:7px;min-height:32px;touch-action:manipulation}
button:focus-visible,button:hover:not(:disabled),textarea:focus-visible,input:focus-visible{outline:none;background:color-mix(in srgb,currentColor 13%,transparent)}
button:focus-visible,input:focus-visible,textarea:focus-visible{text-decoration:underline;text-underline-offset:4px}
button:disabled{cursor:default;opacity:.52}.primary,button[aria-pressed=true]{background:light-dark(#222,#eee);color:light-dark(white,#181818);font-weight:550}
.primary:hover:not(:disabled),button[aria-pressed=true]:hover,.primary:focus-visible{background:light-dark(#484848,#ccc)}
.options{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}.options button{flex:1;white-space:nowrap}
.main{display:flex;flex-direction:column;gap:5px}.controls button{flex:1;min-width:32px}.controls input{flex:1;min-width:45px;width:100%;accent-color:currentColor;margin:0;height:32px}
.finish .amount,.finish .name,.complete{color:var(--green)}.finish input{accent-color:var(--green)}.finish button[aria-pressed=true]{background:var(--green);color:light-dark(#fff,#102d22)}
.amount{font-size:.91em;font-weight:600;white-space:nowrap}.title{flex:1;min-width:0}.title small{display:block}.stepper{flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap}.stepper .controls{margin-left:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,9em),1fr));gap:8px}.grid .row{padding:8px;border:1px solid var(--hair);border-radius:10px;display:flex;flex-direction:column;justify-content:space-between}
.grid .row.finish{background:color-mix(in srgb,var(--green) 7%,transparent)}.tile{background:transparent;text-align:left;flex:1;padding:0 2px}.tile:disabled{opacity:1}
.extras{padding:7px 0}.extras .options button{white-space:normal}.extras h4{margin-top:9px}textarea{width:100%;background:var(--wash);border:1px solid var(--hair);border-radius:7px;padding:8px;resize:vertical;margin-top:8px}
footer{border-top:1px solid var(--hair);padding-top:9px}footer small{flex:1 1 7em}.toolbar{display:flex;justify-content:space-between;gap:5px;flex-wrap:wrap;margin-bottom:8px}.toolbar button,header button{font-size:.86em}.quiet{background:none;padding-inline:4px}.warning{padding-block:6px}
@container(min-width:28em){.main{flex-direction:row;align-items:center}.main>.between{flex:1}.main>.controls{flex:1.2}.stepper>.controls{flex:0}}
@media(pointer:coarse){button,.controls input{min-height:44px}.controls button{min-width:38px}}
`
function planInfo(item) {
  return [item.reps && '每组 '+item.reps+' 次',item.seconds && '每组 '+item.seconds+' 秒',item.weightKg && item.weightKg+' kg'].filter(Boolean).join(' · ')
}
const range = (n) => Array.from({length:n},(_,i)=>i)
const clamp = (n,max) => Math.min(max,Math.max(0,n))
const faces = ['😌','🙂','😐','😓','🥵']

export function mountInteraction(element,spec,request) {
  const root = element.shadowRoot || element.attachShadow({mode:'open'})
  let width = 0, scale = 1, mode, menu = false, extras = false, expanded = false
  const c = new RecordController(request,draw)
  const target = spec.items.reduce((n,i)=>n+i.target,0)
  const sum = () => Object.values(c.values.items).reduce((a,b)=>a+b,0)
  function choose() {
    mode = layout(spec,width,c.override,scale)
  }
  function row(item) {
    const {id,name,target:max} = item, value = c.values.items[id], n = value ?? 0
    const set = v => c.change('items',id,v)
    const full = n === max
    const count = html`<span class="amount" aria-live="polite" .textContent=${(full?'✓ ':'')+(value==null?'–':n)+'/'+max}></span>`
    const title = html`<div class="title"><h4 class="name">${name}</h4><small>${planInfo(item)}</small></div>`
    const step = (sign) => html`<button ?disabled=${c.locked || (sign>0?full:n===0)} aria-label=${name+(sign>0?'增加':'减少')+'一'+spec.unit}
      @click=${()=>set(n+sign)}>${sign>0?'＋':'−'}</button>`
    const clear = html`<button class="quiet" ?disabled=${c.locked} aria-label=${name+(value==null?'明确记零':'清除记录')}
      @click=${()=>set(value==null?0:null)}>${value==null?'记 0':'清除'}</button>`
    const layoutName = mode.selected
    if (layoutName === 'grid') return html`<div class=${'row'+(full?' finish':'')}>
      <button class="tile" ?disabled=${c.locked||full} @click=${()=>set(n+1)} aria-label=${name+' 增加一'+spec.unit}>${title}</button>
      <div class="between">${count}${clear}</div><div class="controls">${step(-1)}${step(1)}</div></div>`
    const segment = layoutName === 'segmented'
    const slider = layoutName === 'slider'
    function preview(event) {
      const k = Number(event.target.value)
      const row = event.target.closest('.row')
      row.classList.toggle('finish',k === max)
      row.querySelector('.amount').textContent = (k===max?'✓ ':'')+k+'/'+max
      root.querySelector('.total').textContent = (sum()-n+k)+' / '+target+' '+spec.unit
    }
    return html`<div class=${'row main '+layoutName+(full?' finish':'')}>
      <div class="between">${title}${count}${segment && value == null ? nothing : clear}</div>
      <div class="controls">
        ${segment ? range(max+1).map(k => html`<button ?disabled=${c.locked} aria-pressed=${String(k===value)}
          aria-label=${name+' '+k+spec.unit} @click=${()=>set(k)}>${k}</button>`)
          : html`${!slider||max>5?step(-1):nothing}
            ${slider ? html`<input type="range" min="0" max=${max} step="1" .value=${String(n)} ?disabled=${c.locked}
              aria-label=${name+' 已完成'+spec.unit+'数'} aria-valuetext=${(value==null?'未记录':n+spec.unit)+'，目标'+max+spec.unit} @input=${preview}
              @change=${event=>set(Number(event.target.value))} @pointercancel=${event=>{event.target.value=String(n); preview(event)}}>` : nothing}
            ${!slider||max>5?step(1):nothing}`}
      </div></div>`
  }
  function extra(field) {
    const {id,name,min,max,step,labels} = field
    const n = c.values.extras[id]
    const set = k => c.change('extras',id,k)
    if (labels) return html`<h4>${name}</h4><div class="options">${labels.map((s,i)=>html`<button ?disabled=${c.locked}
      aria-pressed=${String(i===n)} @click=${()=>set(n===i?null:i)}>${labels.length===5?faces[i]+' ':''}${s}</button>`)}</div>`
    const ticks = Math.round((max-min)/step)
    const value = k => Number((min+clamp(k,ticks)*step).toFixed(3))
    const index = Math.round(((n??min)-min)/step)
    const quick = field.unit==='分钟' && min===0 && max===120 && step===5 ? [15,30,45,60,90] :
      [...new Set([0,.25,.5,.75,1].map(k=>value(Math.round(k*ticks))))]
    return html`<div class="between"><h4>${name}　${n??'–'} ${field.unit}</h4>
      <button class="quiet" ?disabled=${c.locked || n==null} @click=${()=>set(null)}>清除</button></div>
      <div class="controls"><button ?disabled=${c.locked || !index} aria-label=${'减少'+name} @click=${()=>set(value(index-1))}>−</button>
      <input type="range" aria-label=${name} min="0" max=${ticks} ?disabled=${c.locked} .value=${String(index)}
        @change=${event=>set(value(Number(event.target.value)))}>
      <button ?disabled=${c.locked || index===ticks} aria-label=${'增加'+name} @click=${()=>set(value(index+1))}>＋</button></div>
      <div class="options">${quick.map(v=>html`<button ?disabled=${c.locked} aria-pressed=${String(n===v)} @click=${()=>set(v)}>${v}</button>`)}</div>`
  }
  function draw() {
    if (c.disposed) return
    if (!mode || mode.override !== c.override) { choose(); mode.override = c.override }
    const done = sum()
    const folded = c.submitted && !expanded
    const missing = spec.items.length - Object.keys(c.values.items).length
    const total = html`<strong class=${'total'+(done===target?' complete':'')} .textContent=${done+' / '+target+' '+spec.unit}></strong>`
    const changeView = name => { c.override=name; menu=false; void c.stage(); draw() }
    render(html`<style>${styles}</style>
      <section aria-label=${spec.title}>
        <header><h3>${spec.title}</h3>${total}
          ${c.submitted ? html`<button @click=${()=>{expanded=!expanded;draw()}}>${folded?'查看':'收起'}</button>` :
          html`<button aria-expanded=${String(menu)} @click=${()=>{menu=!menu;draw()}}>${modes[mode.selected]} ▾</button>`}
        </header>
        ${menu && !c.submitted ? html`<div class="options">${['',...mode.available].map(k=>html`<button
          aria-pressed=${String(k===c.override)} @click=${()=>changeView(k)}>${modes[k]||'自动'}</button>`)}</div>
          <small>${mode.reason}</small>` : nothing}
        ${folded ? nothing : html`
          <div class=${'rows '+(mode.selected==='grid'?'grid':'')}>${spec.items.map(row)}</div>
          <div class="toolbar"><button aria-expanded=${String(extras)} @click=${()=>{extras=!extras;draw()}}>${extras?'收起':'补充记录'} ${extras?'−':'＋'}</button>
          <small>${missing ? missing+' 项未记录' : done===target ? '✓ 全部完成' : '已记录全部项目'}</small></div>
          ${extras||c.submitted ? html`<div class="extras">${spec.extras.map(extra)}
            <textarea ?disabled=${c.locked} aria-label="备注" placeholder="备注（可选）" rows="2" maxlength="300"
              .value=${c.values.note||''} @input=${e=>c.change('note',null,e.target.value)} @blur=${e=>{if(!e.relatedTarget?.classList.contains('primary')) void c.flush()}}></textarea></div>` :
            html`<small>${spec.extras.filter(f=>c.values.extras[f.id]!=null).map(f=>f.name+' '+(f.labels?.[c.values.extras[f.id]]??(c.values.extras[f.id]+f.unit))).join(' · ')} ${c.values.note}</small>`}
        `}
        ${c.conflict ? html`<div class="warning"><small>最新记录 · ${spec.items.map(i=>i.name+' '+(c.conflict.values.items[i.id]??'–')).join('，')}
          ${spec.extras.map(f=>f.name+' '+(f.labels?.[c.conflict.values.extras[f.id]]??(c.conflict.values.extras[f.id]==null?'–':c.conflict.values.extras[f.id]+f.unit))).join('，')} ${c.conflict.values.note}</small>
          <div class="options"><button @click=${()=>c.resolve(false)}>采用最新记录</button><button @click=${()=>c.resolve(true)}>使用本机记录</button></div></div>` : nothing}
        <footer><small role="status">${c.status}</small>
          ${c.submitted ? nothing : html`<button class="primary" ?disabled=${c.locked||!c.online||!recorded(c.values)} @click=${()=>c.submit()}>发送记录 ↑</button>`}
        </footer>
      </section>`,root)
  }
  const observer = new ResizeObserver(([entry])=>{
    const next = Math.floor(entry.contentRect.width)-26
    const nextScale = parseFloat(getComputedStyle(element).fontSize)/16
    if (width===next && scale===nextScale) return
    width=next;scale=nextScale;mode=null;draw()
  })
  observer.observe(element)
  const flush = ()=>{ if (document.hidden) void c.flush() }
  document.addEventListener('visibilitychange',flush)
  draw()
  void c.open()
  return {receive:s=>c.receive(s), refresh:()=>c.refresh(), offline:()=>c.offline(),
    dispose:()=>{ observer.disconnect();document.removeEventListener('visibilitychange',flush);c.dispose();render(nothing,root) }}
}
