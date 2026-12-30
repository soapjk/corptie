import type { BaselineSnapshot } from '../../main/windowsBaseline'

const limits = { page: 20, subscription: 20, scroll: 200, stream: 200 } as const
type Metric = keyof typeof limits
export class Samples {
  private readonly values: number[] = []
  constructor(readonly limit: number) {}
  add(ms: number) {
    if (this.values.length < this.limit && Number.isFinite(ms) && ms >= 0) this.values.push(ms)
  }
  summary() {
    const values = [...this.values].sort((a, b) => a - b)
    const quantile = (fraction: number) => values.length
      ? Math.round(values[Math.ceil(fraction * values.length) - 1] * 100) / 100 : null
    return { count: values.length, target: this.limit, p50Ms: quantile(.5), p95Ms: quantile(.95) }
  }
}

export class LocalBaseline {
  private readonly samples = { page: new Samples(limits.page), subscription: new Samples(limits.subscription),
    scroll: new Samples(limits.scroll), stream: new Samples(limits.stream) }
  private first?: BaselineSnapshot
  private maxMessages = 0
  private pageStart?: number
  private active = true
  private epoch = 0
  constructor(private readonly localScope: string) {}
  ready() {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      void window.desktop.baseline().then(snapshot => { this.first = snapshot }).catch(() => {})
    }))
    document.addEventListener('visibilitychange', () => { this.pageStart = undefined; ++this.epoch })
  }
  accepts(scope: string) { return scope === this.localScope && this.active && !document.hidden }
  count(scope: string, messages: number) {
    if (this.accepts(scope)) this.maxMessages = Math.max(this.maxMessages, messages)
  }
  navigate() { this.pageStart = document.hidden ? undefined : performance.now() }
  commitPage(consoleVisible: boolean) {
    this.active = consoleVisible
    ++this.epoch
    if (this.pageStart !== undefined) this.afterFrame('page', this.pageStart)
    this.pageStart = undefined
  }
  afterFrame(name: Metric, start: number, valid = () => true) {
    const epoch = this.epoch
    requestAnimationFrame(() => {
      if (epoch === this.epoch && !document.hidden && valid()) this.samples[name].add(performance.now() - start)
    })
  }
  scroll(scope: string, messages: number, interval: number) {
    if (!this.accepts(scope) || messages < 10000) return
    this.samples.scroll.add(interval)
  }
  summary(now: BaselineSnapshot) {
    const first = this.first
    const metrics = Object.fromEntries(Object.entries(this.samples).map(([k, samples]) => [k, samples.summary()]))
    const missing = Object.keys(metrics).filter(k => metrics[k].count < metrics[k].target)
    if (first?.elapsedFromProcessStartMs == null || first.desktopBuild !== now.desktopBuild) missing.push('startup')
    if (this.maxMessages < 10000) missing.push('history')
    return { schemaVersion: 1, first, now, maxMessages: this.maxMessages, metrics, missing,
      method: 'Process creation to second workbench frame. First visible samples, nearest rank. Page commit, local subscription and active updates to next frame. Scroll frame intervals with >=10000 loaded messages.' }
  }
}

export let baseline: LocalBaseline | undefined
export function enableBaseline(scope: string) { baseline = new LocalBaseline(scope) }
