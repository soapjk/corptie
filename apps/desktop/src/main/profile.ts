import {app} from 'electron'
import {mkdirSync,mkdtempSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {initializeLanguage,type UiLanguage} from '../bridge/locale'

export const testing = !app.isPackaged && process.env.CORPTIE_DESKTOP_TEST === '1'
app.setName('Corptie Desktop')
const dataName = process.platform === 'win32' && app.isPackaged ? 'Corptie Desktop' : 'Corptie Desktop Preview'
export const userData = testing ? mkdtempSync(join(app.getPath('temp'), 'corptie-ui-test-'))
  : join(app.getPath('appData'), dataName)
mkdirSync(userData, { recursive: true, mode: 0o700 })
app.setPath('userData', userData)
export const preferences = !testing && process.platform === 'win32' && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, dataName) : userData
if (preferences !== userData) mkdirSync(preferences, { recursive: true, mode: 0o700 })

const file = join(preferences,'language')
let language:UiLanguage='zh-CN'
try { if (readFileSync(file,'utf8')==='en') language='en' } catch { /* First launch */ }
initializeLanguage(language)
export const startupLanguage=language
export function languagePreference(next?:UiLanguage) {
  if (next && next!==language) {
    const temp=file+'.'+randomUUID()
    writeFileSync(temp,next,{flag:'wx',mode:0o600})
    renameSync(temp,file)
    language=next
  }
  return language
}
