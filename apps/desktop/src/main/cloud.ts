import { uiText } from '../bridge/locale'
import { join } from 'node:path'
import { BrowserWindow, ipcMain, nativeTheme } from 'electron'
import type { LoginAction, LoginResult } from '../bridge/account'
import { submitLogin } from './login'
import { z } from 'zod'
import { AccountStore, thumbnail, type AccountTransport } from './account'
import { windowsSession } from './windowsCredentials'
import type { NativeSession } from './nativeSession'

const profileResponse = z.object({
  sub: z.string().min(1), name: z.string().nullish(), email: z.string(),
  email_verified: z.boolean().optional(), created_at: z.string().optional(), picture: z.string().nullish()
})

type LoginUI = { home: string; partition: string; overlay: () => { height: number; color: string; symbolColor: string } }

function login(parent: BrowserWindow, isolated: NativeSession, ui: LoginUI, recoveryOnly = false) {
  return new Promise<void>((resolve, reject) => {
    const url = ui.home + (recoveryOnly ? 'recover' : 'login')
    const win = new BrowserWindow({
      parent, modal: true, width: 454, height: 562, useContentSize: true, show: false,
      resizable: false, maximizable: false, autoHideMenuBar: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff',
      ...(process.platform === 'win32' && { titleBarStyle: 'hidden' as const, titleBarOverlay: ui.overlay() }),
      title: recoveryOnly ? uiText('找回密码', "Reset password") : uiText('登录 Corptie', "Sign in to Corptie"), icon: join(__dirname, 'ui', 'icon.png'),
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
        const result = await submitLogin(input, recoveryOnly, (address, init) => isolated.email(address, init))
        if (result === 'signedIn' || (recoveryOnly && result === 'resetSent')) completed = true
        if (result === 'signedIn' && !win.isDestroyed()) win.destroy()
        return result
      } finally { submitting = false }
    })
    void win.loadURL(url).catch(failed)
  })
}

export function request(ses: NativeSession, path: string, method = 'GET', data?: object): Promise<unknown> {
  return ses.request(path, method, data)
}

export function cloudAccount(parent: BrowserWindow, testing: boolean, ui: LoginUI,
  logoutImpact: AccountTransport['logoutImpact'], disconnectCloud: () => void) {
  const active = windowsSession(testing)
  const store = new AccountStore({
    hasSession: async () => active.hasSession(),
    signIn: async () => {
      if (testing) throw new Error('ACCOUNT_VERIFY')
      await login(parent, active, ui)
    },
    read: async () => {
      const value = profileResponse.parse(await request(active, '/v1/account'))
      return { user: { id: value.sub, name: value.name, email: value.email, image: value.picture,
        emailVerified: value.email_verified, createdAt: value.created_at } }
    },
    devices: () => request(active, '/v1/devices'),
    revoke: id => request(active, '/v1/devices/' + id, 'DELETE'),
    logoutImpact,
    signOut: async () => {
      // Retire the reviewed scopes before waiting on the network.
      disconnectCloud()
      const reply = await request(active, '/v1/account/authorization', 'DELETE')
      if (!z.object({success:z.literal(true)}).safeParse(reply).success) throw Error('ACCOUNT_UNCONFIRMED')
    },
    clear: async () => active.clear(),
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
