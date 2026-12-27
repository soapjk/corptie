import { join } from 'node:path'
import { BrowserWindow, ipcMain, nativeTheme, session, type Session } from 'electron'
import type { LoginAction, LoginResult } from '../bridge/account'
import { submitLogin } from './login'
import { z } from 'zod'
import { AccountStore, cloudOrigin, thumbnail } from './account'

const profileResponse = z.object({
  sub: z.string().min(1), name: z.string().nullish(), email: z.string(),
  email_verified: z.boolean().optional(), created_at: z.string().optional(), picture: z.string().nullish()
})

function trusted(value: string) {
  try {
    const url = new URL(value)
    return url.origin === cloudOrigin && url.protocol === 'https:' && !url.username && !url.password
  } catch { return false }
}
function partition(name: string) {
  const isolated = session.fromPartition(name, { cache: false })
  isolated.setPermissionCheckHandler(() => false)
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.on('will-download', e => e.preventDefault())
  isolated.webRequest.onBeforeRequest((request, done) => {
    if (!trusted(request.url)) return done({ cancel: true })
    const path = new URL(request.url).pathname
    done({ cancel: request.resourceType === 'subFrame' ||
      (request.resourceType === 'mainFrame' && !(path.startsWith('/auth/') || path === '/account')) })
  })
  return isolated
}

type LoginUI = { home: string; partition: string; overlay: () => { height: number; color: string; symbolColor: string } }

function login(parent: BrowserWindow, isolated: Session, ui: LoginUI, recoveryOnly = false) {
  return new Promise<void>((resolve, reject) => {
    const url = ui.home + (recoveryOnly ? 'recover' : 'login')
    const win = new BrowserWindow({
      parent, modal: true, width: 454, height: 562, useContentSize: true, show: false,
      resizable: false, maximizable: false, autoHideMenuBar: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff',
      ...(process.platform === 'win32' && { titleBarStyle: 'hidden' as const, titleBarOverlay: ui.overlay() }),
      title: recoveryOnly ? '找回密码' : '登录 Corptie', icon: join(__dirname, 'ui', 'icon.png'),
      webPreferences: {
        partition: ui.partition, preload: join(__dirname, 'preload.cjs'), sandbox: true,
        contextIsolation: true, nodeIntegration: false, webviewTag: false,
        webSecurity: true, devTools: false, spellcheck: false
      }
    })
    const web = win.webContents
    let submitting = false
    let completed = false
    const failed = () => {
      reject(new Error('ACCOUNT_VERIFY'))
      if (!win.isDestroyed()) win.destroy()
    }
    const updateOverlay = () => {
      if (process.platform === 'win32' && !win.isDestroyed()) win.setTitleBarOverlay(ui.overlay())
    }
    nativeTheme.on('updated', updateOverlay)
    web.setWindowOpenHandler(() => ({ action: 'deny' }))
    web.on('will-attach-webview', e => e.preventDefault())
    web.on('will-navigate', e => e.preventDefault())
    web.once('render-process-gone', failed)
    win.once('ready-to-show', () => win.show())
    win.on('close', event => { if (submitting) event.preventDefault() })
    win.once('closed', () => {
      nativeTheme.removeListener('updated', updateOverlay)
      ipcMain.removeHandler('desktop:cloud-login')
      if (completed) resolve()
      else reject(new Error('ACCOUNT_CANCELLED'))
    })
    ipcMain.handle('desktop:cloud-login', async (event, input: LoginAction): Promise<LoginResult> => {
      if (event.sender !== web || event.senderFrame !== web.mainFrame || web.mainFrame.url !== url) throw new Error('DENIED')
      if (submitting || completed) return 'busy'
      submitting = true
      try {
        const result = await submitLogin(input, recoveryOnly, (address, init) => isolated.fetch(address, init))
        if (result === 'signedIn' || (recoveryOnly && result === 'resetSent')) completed = true
        if (result === 'signedIn' && !win.isDestroyed()) win.destroy()
        return result
      } finally { submitting = false }
    })
    void win.loadURL(url).catch(failed)
  })
}

export async function request(ses: Session, path: string, method = 'GET', data?: object): Promise<unknown> {
  const res = await ses.fetch(cloudOrigin + path, {
    method, credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
    headers: { Accept: 'application/json', Origin: cloudOrigin, ...(data && { 'Content-Type': 'application/json' }) },
    body: data && JSON.stringify(data)
  })
  if (res.status === 404 && path === '/v1/account' && method === 'GET') throw new Error('ACCOUNT_LEGACY')
  if (res.status === 401) throw new Error('ACCOUNT_EXPIRED')
  if (res.status === 403) throw new Error(method === 'GET' ? 'ACCOUNT_RESTRICTED' : 'ACCOUNT_WRITE_DENIED')
  if (!res.ok) throw new Error(res.status >= 400 && res.status < 500 ? 'ACCOUNT_REJECTED' : 'ACCOUNT_OFFLINE')
  return res.json()
}

// The website session is a first-party Cloud principal (services/cloud/src/auth.ts).
// Only Windows keeps this isolated Chromium cookie jar between launches. Never
// open a persistent partition or call safeStorage on the macOS test host.
export function cloudAccount(parent: BrowserWindow, testing: boolean, ui: LoginUI) {
  const active = partition(process.platform === 'win32' && !testing ? 'persist:corptie-account-v1' : 'cloud-volatile')
  const clear = async (target: Session) => {
    await target.clearStorageData()
    await target.cookies.flushStore()
  }
  const read = async (target: Session) => {
    try {
      const value = profileResponse.parse(await request(target, '/v1/account'))
      return { user: { id: value.sub, name: value.name, email: value.email, image: value.picture,
        emailVerified: value.email_verified, createdAt: value.created_at } }
    } catch (e) {
      if (e instanceof Error && e.message === 'ACCOUNT_LEGACY') return request(target, '/api/auth/get-session')
      throw e
    }
  }
  const signOut = async (target: Session) => {
    const reply = await request(target, '/api/auth/sign-out', 'POST', {})
    if (!z.object({ success: z.literal(true) }).safeParse(reply).success) throw new Error('ACCOUNT_UNCONFIRMED')
  }
  const store = new AccountStore({
    hasSession: async () => (await active.cookies.get({ url: cloudOrigin + '/api/auth/get-session' })).length > 0,
    signIn: async () => {
      if (testing) throw new Error('ACCOUNT_VERIFY')
      try { await login(parent, active, ui); await active.cookies.flushStore() }
      catch (error) { await clear(active); throw error }
    },
    read: () => read(active),
    devices: () => request(active, '/v1/devices'),
    revoke: id => request(active, '/v1/devices/' + id, 'DELETE'),
    signOut: () => signOut(active),
    clear: () => clear(active),
    recover: async () => {
      if (testing) throw new Error('ACCOUNT_VERIFY')
      await login(parent, active, ui, true)
    },
    edit: async (subject, edit, changed) => {
      const result = profileResponse.parse(await request(active, '/v1/account', 'POST',
        { subject, name: edit.name, ...(changed ? { picture: edit.picture || null } : {}) }))
      if (result.sub !== subject || result.name !== edit.name ||
          (changed && edit.picture ? !thumbnail(result.picture ?? '') : (result.picture ?? '') !== edit.picture)) {
        throw new Error('ACCOUNT_UNCONFIRMED')
      }
      return { name: edit.name, picture: result.picture ?? '' }
    }
  })
  return Object.assign(store, {cloudSession:active})
}
