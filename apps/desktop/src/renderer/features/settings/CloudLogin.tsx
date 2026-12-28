import { useState, type FormEvent } from 'react'
import { Eye, EyeOff, LockKeyhole, Mail, User } from 'lucide-react'
import type { LoginAction, LoginBridge, LoginResult } from '../../../bridge/account'
import './login.css'

declare global {
  interface Window { cloudLogin: LoginBridge }
}

const messages = {
  updateClient: '连接协议版本不兼容，请更新本机 Corptie 后重试。',
  updateCloud: '连接协议版本不兼容，请联系管理员更新 Corptie Cloud 后重试。',
  unavailable: '账号服务暂时不可用，请稍后重试。',
  offline: '暂时无法连接，请检查网络后重试。',
  invalidCredentials: '邮箱或密码不正确，请重试。',
  invalidFields: '请检查邮箱、显示名和密码格式。',
  registrationClosed: '暂未开放注册，请使用已有账号登录。',
  rateLimited: '操作过于频繁，请稍后再试。',
  busy: '账号操作正在进行，请稍后重试。'
}

const weave = <svg className="login-weave" aria-hidden="true" viewBox="0 0 454 166" preserveAspectRatio="none">
  {Array.from({ length: 19 }, (_, i) => {
    const t = i / 18
    return <path key={i} opacity={.56 + .44 * Math.sin(t * Math.PI)}
      d={`M-8 ${41+80*t} C66 ${8+112*t} 141 ${147-14*t} 226 ${81-2*t} S373 ${27+108*t} 464 ${69+17*t}`}/>
  })}
</svg>

const title = { login: '登录 Corptie', register: '创建账号', recover: '找回密码', resend: '验证邮箱' }
const button = { login: '登录', register: '创建账号', recover: '发送重置邮件', resend: '重新发送验证邮件' }

export function CloudLogin({ recoveryOnly }: { recoveryOnly: boolean }) {
  const [mode, setMode] = useState<LoginAction['op']>(recoveryOnly ? 'recover' : 'login')
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [closed, setClosed] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState(false)
  const registering = mode === 'register'
  const signingIn = mode === 'login'
  const subtitle = sent ? (mode === 'recover' ? '如果该邮箱已注册，你会收到密码重置链接。' : '请打开邮件中的验证链接，然后返回登录。')
    : signingIn ? '管理你的账号和设备' : registering ? '注册后需验证邮箱' : mode === 'recover'
      ? '输入账号邮箱，获取密码重置链接' : '请先验证邮箱，再登录。'

  function switchTo(op: LoginAction['op']) {
    setMode(op)
    setPassword('')
    setVisible(false)
    setSent(false)
    setError('')
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || sent) return
    const address = email.trim()
    if (!/^[^\s@]+@[^\s@]+$/.test(address)) return setError('请输入有效的邮箱地址。')
    if (registering && !name.trim()) return setError('请输入显示名。')
    if ((signingIn || registering) && !password) return setError('请输入密码。')
    if (registering && password.length < 8) return setError('密码至少需要 8 个字符。')
    const action: LoginAction = mode === 'register' ? { op: mode, email: address, password, name: name.trim() }
      : mode === 'login' ? { op: mode, email: address, password } : { op: mode, email: address }
    setBusy(true)
    setError('')
    setVisible(false)
    try {
      const result: LoginResult = await window.cloudLogin.submit(action)
      if (result === 'signedIn') { setPassword(''); return }
      if (result === 'unverified') return switchTo('resend')
      if (result === 'verificationSent' || result === 'resetSent') {
        switchTo(result === 'resetSent' ? 'recover' : 'resend')
        setSent(true)
        return
      }
      if (result === 'registrationClosed') { switchTo('login'); setClosed(true) }
      if (result === 'invalidCredentials') setPassword('')
      setError(messages[result])
    } catch { setError(messages.unavailable) }
    finally { setBusy(false) }
  }

  return <main className={'cloud-login' + (registering ? ' registering' : '')}>
    <div className="login-drag" aria-hidden="true"/>
    {weave}
    <img src="/icon.png" width={77} height={77} alt="" draggable={false}/>
    <h1>{sent ? '请查收邮件' : title[mode]}</h1>
    <p role="status">{subtitle}</p>
    <form noValidate onSubmit={submit} aria-busy={busy}>
      {!sent && <fieldset disabled={busy}>
        {registering && <div>
          <label htmlFor="login-name">显示名</label>
          <div className="login-field"><User size={17}/>
            <input id="login-name" value={name} autoComplete="name" maxLength={100}
              onChange={e => setName(e.target.value)} placeholder="请输入显示名"/>
          </div>
        </div>}
        <div>
          <label htmlFor="login-email">邮箱</label>
          <div className="login-field"><Mail size={17}/>
            <input id="login-email" type="email" autoComplete="username" placeholder="请输入邮箱地址"
              value={email} onChange={e => setEmail(e.target.value)} maxLength={320}/>
          </div>
        </div>
        {(signingIn || registering) && <div>
          <div className="login-label">
            <label htmlFor="login-password">密码</label>
            {signingIn && <button type="button" onClick={() => switchTo('recover')}>忘记密码？</button>}
          </div>
          <div className="login-field"><LockKeyhole size={17}/>
            <input id="login-password" type={visible ? 'text' : 'password'} value={password} maxLength={128}
              autoComplete={registering ? 'new-password' : 'current-password'} onChange={e => setPassword(e.target.value)}
              placeholder={registering ? '至少 8 个字符' : '请输入密码'}/>
            <button className="icon" type="button" aria-label={visible ? '隐藏密码' : '显示密码'}
              onClick={() => setVisible(!visible)}>{visible ? <EyeOff/> : <Eye/>}</button>
          </div>
        </div>}
        {error && <p role="alert" className="warning">{error}</p>}
        <button className="primary" type="submit">{busy ? '正在处理…' : button[mode]}</button>
      </fieldset>}
      {sent && <p className="login-address">{email.trim()}</p>}
      {recoveryOnly ? sent && <button className="primary" type="button" onClick={() => window.close()}>完成</button>
        : !(closed && signingIn) && <div className="login-alt">
          {signingIn && '还没有账号？'}
          <button type="button" disabled={busy} onClick={() => switchTo(signingIn ? 'register' : 'login')}>
            {signingIn ? '创建账号' : '返回登录'}
          </button>
        </div>}
    </form>
  </main>
}
