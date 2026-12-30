import { uiText } from '../../../bridge/locale'
import { lazy, Suspense, useState, type ReactNode } from 'react'
import { ChevronLeft, Folder, FolderOpen, RefreshCw } from 'lucide-react'
import type { FolderPage, SessionFile } from '../../../bridge/api'
import { explain, IconButton } from '../../ui/common'

import { scopeOf } from '../../../bridge/devices'
import type { Pin } from '../../../bridge/management'

const PinnedResource = lazy(() => import('../management/Library').then(module => ({ default: module.PinnedResource })))
export function ArtifactButton({ id, pin, children }: { id: string; pin: Pin; children: ReactNode }) {
  const [open, show] = useState(false)
  return <><button type="button" className="file-link" onClick={() => show(true)}>{children}</button>
    {open && <Suspense fallback={<small>{uiText("正在打开交付物…", "Opening artifact…")}</small>}>
      <PinnedResource scope={scopeOf(id)} pin={pin} close={() => show(false)}/>
    </Suspense>}</>
}

export function FileButton({ id, file, children }: { id: string; file: SessionFile; children: ReactNode }) {
  const [busy, working] = useState(false)
  const [notice, note] = useState('')
  const [text, show] = useState<string>()
  async function open() {
    if (busy) return
    if (text !== undefined) { show(undefined); return }
    working(true)
    note('')
    try {
      const result = await window.desktop.sessionFile(id, file)
      if (result.status === 'text') show(result.content)
      if (result.status === 'openFailed') note(uiText('副本已保存，未能使用系统 App 打开。', "The copy was saved, but could not be opened in the default app."))
      if (result.status === 'saved') note(uiText('已保存副本', "Copy saved"))
    } catch (e) { note(explain(e)) }
    finally { working(false) }
  }
  return <>
    <button disabled={busy} className="file-link" title={file.path} onClick={open}>{children}{busy && '…'}</button>
    {notice && <small role="status">{notice}</small>}
    {text !== undefined && <pre>{text}</pre>}
  </>
}

export { messagePath } from '../../../client/messagePath'

type FolderState = FolderPage & { path: string }
export function WorkspaceFiles({ id }: { id: string }) {
  const [stack, set] = useState<FolderState[]>([])
  const [busy, working] = useState(false)
  const [error, fail] = useState('')
  const current = stack.at(-1)
  async function load(path: string, mode: 'enter' | 'more' | 'refresh') {
    if (busy) return
    working(true)
    fail('')
    try {
      const page = await window.desktop.folder(id, { path, binding: current?.binding,
        cursor: mode === 'more' ? current?.nextCursor ?? undefined : undefined })
      const entries = mode === 'more' && current ? current.entries.concat(page.entries) : page.entries
      set([...(mode === 'enter' ? stack : stack.slice(0, -1)), { ...page, path, entries }])
    } catch (e) { fail(explain(e)); set([]) }
    finally { working(false) }
  }
  return <section>
    <div className="detail-path">
      <button disabled={busy} onClick={() => { if (current) set([]); else void load('', 'enter') }}>
        <FolderOpen size={14}/>{uiText("工作区文件", "Workspace Files")}</button>
      {current && <>
        <IconButton label={uiText("上一级", "Parent Folder")} disabled={busy} onClick={() => set(stack.slice(0, -1))}><ChevronLeft size={14}/></IconButton>
        <IconButton label={uiText("刷新", "Refresh")} disabled={busy} onClick={() => void load(current.path, 'refresh')}><RefreshCw size={14}/></IconButton>
      </>}
    </div>
    {error && <small role="alert">{error}</small>}
    {busy && <small role="status">{uiText("正在读取…", "Reading…")}</small>}
    {current?.path && <span className="clip" title={current.path}>{current.path}</span>}
    {current?.entries.map(entry => {
      const path = current.path ? current.path + '/' + entry.name : entry.name
      return entry.directory ?
        <button className="file-link" key={path} disabled={busy} onClick={() => void load(path, 'enter')}><Folder size={13}/>{entry.name}</button> :
        <FileButton key={path} id={id} file={{ source: 'workspace', binding: current.binding, path }}>{entry.name}</FileButton>
    })}
    {current?.entries.length === 0 && <small>{uiText("此目录没有可查看的文件", "No files to display in this folder")}</small>}
    {current?.nextCursor && <button disabled={busy} onClick={() => void load(current.path, 'more')}>{uiText("加载更多", "Load more")}</button>}
  </section>
}
