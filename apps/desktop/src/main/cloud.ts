import { BrowserWindow, dialog, session, type Session } from 'electron'
import { z } from 'zod'
import { AccountStore, cloudOrigin, sameSubject } from './account'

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

function login(parent: BrowserWindow, isolated: Session) {
  return new Promise<void>((resolve, reject) => {
    const win = new BrowserWindow({ parent, modal: true, width: 490, height: 690,
      autoHideMenuBar: true, title: '登录 Corptie Cloud', webPreferences: {
        session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, devTools: false, spellcheck: false
      } })
    const web = win.webContents
    web.setWindowOpenHandler(() => ({ action: 'deny' }))
    web.on('will-attach-webview', e => e.preventDefault())
    web.on('did-navigate', (_, url) => {
      if (trusted(url) && new URL(url).pathname === '/account') {
        resolve()
        win.destroy()
      }
    })
    const failed = () => {
      reject(new Error('ACCOUNT_VERIFY'))
      if (!win.isDestroyed()) win.destroy()
    }
    web.once('render-process-gone', failed)
    web.on('did-fail-load', (_, code, _description, _url, main) => { if (main && code !== -3) failed() })
    win.once('closed', () => reject(new Error('ACCOUNT_CANCELLED')))
    void win.loadURL(cloudOrigin + '/auth/sign-in').catch(failed)
  })
}

async function request(ses: Session, path: string, method = 'GET', data?: object) {
  const res = await ses.fetch(cloudOrigin + path, {
    method, credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
    headers: { Accept: 'application/json', Origin: cloudOrigin, ...(data && { 'Content-Type': 'application/json' }) },
    body: data && JSON.stringify(data)
  })
  if (res.status === 401) throw new Error('ACCOUNT_EXPIRED')
  if (res.status === 403) {
    const recent = z.object({ code: z.literal('RECENT_AUTHENTICATION_REQUIRED') })
    throw new Error(recent.safeParse(await res.json().catch(() => null)).success
      ? 'RECENT_AUTHENTICATION_REQUIRED' : 'ACCOUNT_RESTRICTED')
  }
  if (!res.ok) throw new Error(res.status >= 400 && res.status < 500 ? 'ACCOUNT_REJECTED' : 'ACCOUNT_OFFLINE')
  return res.json()
}

// The website session is a first-party Cloud principal (services/cloud/src/auth.ts).
// Only Windows keeps this isolated Chromium cookie jar between launches. Never
// open a persistent partition or call safeStorage on the macOS test host.
export function cloudAccount(parent: BrowserWindow, testing: boolean) {
  const active = partition(process.platform === 'win32' && !testing ? 'persist:corptie-account-v1' : 'cloud-volatile')
  const verify = partition('cloud-verify')
  const clear = async (target: Session) => {
    await target.clearStorageData()
    await target.cookies.flushStore()
  }
  const read = (target: Session) => request(target, '/api/auth/get-session')
  const signOut = async (target: Session) => {
    const reply = await request(target, '/api/auth/sign-out', 'POST', {})
    if (!z.object({ success: z.literal(true) }).safeParse(reply).success) throw new Error('ACCOUNT_UNCONFIRMED')
  }
  async function verified<T>(subject: string, message: string, detail: string, action: () => Promise<T>) {
    if (testing) throw new Error('ACCOUNT_VERIFY')
    await clear(verify)
    try {
      await login(parent, verify)
      sameSubject(await read(verify), subject)
      const answer = await dialog.showMessageBox(parent, { type: 'question', title: '我的账号',
        message, detail, buttons: ['取消','确认'], cancelId: 0, defaultId: 0 })
      if (answer.response !== 1) throw new Error('ACCOUNT_CANCELLED')
      return await action()
    } finally {
      if ((await verify.cookies.get({ url: cloudOrigin })).length) await signOut(verify).catch(() => {})
      await clear(verify)
    }
  }
  return new AccountStore({
    hasSession: async () => (await active.cookies.get({ url: cloudOrigin + '/api/auth/get-session' })).length > 0,
    signIn: async () => {
      if (testing) throw new Error('ACCOUNT_VERIFY')
      try { await login(parent, active); await active.cookies.flushStore() }
      catch (error) { await clear(active); throw error }
    },
    read: () => read(active),
    devices: () => request(active, '/v1/devices'),
    revoke: async (id, subject, label) => {
      const path = '/v1/devices/' + id
      try { return await request(active, path, 'DELETE') }
      catch (e) {
        // Only a definitive recent-auth rejection can initiate a new, confirmed operation.
        if (!(e instanceof Error) || e.message !== 'RECENT_AUTHENTICATION_REQUIRED') throw e
        return verified(subject, '确认撤销设备授权？', label + ' · ' + id.slice(0,8),
          () => request(verify, path, 'DELETE'))
      }
    },
    signOut: () => signOut(active),
    clear: () => clear(active),
    edit: (subject, edit) => verified(subject, '确认保存账号资料？',
      edit.name + '\n' + (edit.picture || '使用默认头像'), async () => {
        const result = await request(verify, '/api/auth/update-user', 'POST', { name: edit.name, image: edit.picture || null })
        if (!z.object({ status: z.literal(true) }).safeParse(result).success) throw new Error('ACCOUNT_UNCONFIRMED')
      })
  })
}
