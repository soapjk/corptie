import { uiText } from '../../../bridge/locale'
import { useState, type FormEvent } from 'react'
import { Eye, EyeOff, LockKeyhole, Mail, User } from 'lucide-react'
import type { LoginAction, LoginBridge, LoginResult } from '../../../bridge/account'
import './login.css'

declare global {
  interface Window { cloudLogin: LoginBridge }
}

const messages = {
  updateClient: uiText('连接协议版本不兼容，请更新本机 Corptie 后重试。', "Protocol mismatch. Update Corptie on this PC and retry."),
  updateCloud: uiText('连接协议版本不兼容，请联系管理员更新 Corptie Cloud 后重试。', "Protocol mismatch. Ask your administrator to update Corptie Cloud."),
  unavailable: uiText('账号服务暂时不可用，请稍后重试。', "Account service unavailable. Try later."),
  offline: uiText('暂时无法连接，请检查网络后重试。', "Cannot connect. Check your network."),
  invalidCredentials: uiText('邮箱或密码不正确，请重试。', "Incorrect email or password."),
  invalidFields: uiText('请检查邮箱、显示名和密码格式。', "Check your email, display name and password format."),
  registrationClosed: uiText('暂未开放注册，请使用已有账号登录。', "Registration unavailable. Sign in with an existing account."),
  rateLimited: uiText('操作过于频繁，请稍后再试。', "Too many attempts. Try again later."),
  busy: uiText('账号操作正在进行，请稍后重试。', "Account operation in progress. Try later.")
}

const weave = <svg className="login-weave" aria-hidden="true" viewBox="0 0 454 166" preserveAspectRatio="none">
  {Array.from({ length: 19 }, (_, i) => {
    const t = i / 18
    return <path key={i} opacity={.56 + .44 * Math.sin(t * Math.PI)}
      d={`M-8 ${41+80*t} C66 ${8+112*t} 141 ${147-14*t} 226 ${81-2*t} S373 ${27+108*t} 464 ${69+17*t}`}/>
  })}
</svg>

const title = { login: uiText('登录 Corptie', "Sign in to Corptie"), register: uiText('创建账号', "Create account"), recover: uiText('找回密码', "Reset password"), resend: uiText('验证邮箱', "Verify email") }
const button = { login: uiText('登录', "Sign in"), register: uiText('创建账号', "Create account"), recover: uiText('发送重置邮件', "Send reset email"), resend: uiText('重新发送验证邮件', "Resend verification email") }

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
  const subtitle = sent ? (mode === 'recover' ? uiText('如果该邮箱已注册，你会收到密码重置链接。', "If the email is registered, you will receive a password reset link.") : uiText('请打开邮件中的验证链接，然后返回登录。', "Open the link in the email and return to sign in."))
    : signingIn ? uiText('管理你的账号和设备', "Manage your account and devices") : registering ? uiText('注册后需验证邮箱', "Verify your email after registration") : mode === 'recover'
      ? uiText('输入账号邮箱，获取密码重置链接', "Enter your account email for a reset link") : uiText('请先验证邮箱，再登录。', "Verify your email before signing in.")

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
    if (!/^[^\s@]+@[^\s@]+$/.test(address)) return setError(uiText('请输入有效的邮箱地址。', "Enter a valid email address."))
    if (registering && !name.trim()) return setError(uiText('请输入显示名。', "Enter your display name."))
    if ((signingIn || registering) && !password) return setError(uiText('请输入密码。', "Enter your password."))
    if (registering && password.length < 8) return setError(uiText('密码至少需要 8 个字符。', "Use at least 8 characters."))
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
    <h1>{sent ? uiText('请查收邮件', "Check your email") : title[mode]}</h1>
    <p role="status">{subtitle}</p>
    <form noValidate onSubmit={submit} aria-busy={busy}>
      {!sent && <fieldset disabled={busy}>
        {registering && <div>
          <label htmlFor="login-name">{uiText("显示名", "Display name")}</label>
          <div className="login-field"><User size={17}/>
            <input id="login-name" value={name} autoComplete="name" maxLength={100}
              onChange={e => setName(e.target.value)} placeholder={uiText("请输入显示名", "Enter display name")}/>
          </div>
        </div>}
        <div>
          <label htmlFor="login-email">{uiText("邮箱", "Email")}</label>
          <div className="login-field"><Mail size={17}/>
            <input id="login-email" type="email" autoComplete="username" placeholder={uiText("请输入邮箱地址", "Enter email address")}
              value={email} onChange={e => setEmail(e.target.value)} maxLength={320}/>
          </div>
        </div>
        {(signingIn || registering) && <div>
          <div className="login-label">
            <label htmlFor="login-password">{uiText("密码", "Password")}</label>
            {signingIn && <button type="button" onClick={() => switchTo('recover')}>{uiText("忘记密码？", "Forgot password?")}</button>}
          </div>
          <div className="login-field"><LockKeyhole size={17}/>
            <input id="login-password" type={visible ? 'text' : 'password'} value={password} maxLength={128}
              autoComplete={registering ? 'new-password' : 'current-password'} onChange={e => setPassword(e.target.value)}
              placeholder={registering ? uiText('至少 8 个字符', "At least 8 characters") : uiText('请输入密码', "Enter password")}/>
            <button className="icon" type="button" aria-label={visible ? uiText('隐藏密码', "Hide password") : uiText('显示密码', "Show password")}
              onClick={() => setVisible(!visible)}>{visible ? <EyeOff/> : <Eye/>}</button>
          </div>
        </div>}
        {error && <p role="alert" className="warning">{error}</p>}
        <button className="primary" type="submit">{busy ? uiText('正在处理…', "Processing…") : button[mode]}</button>
      </fieldset>}
      {sent && <p className="login-address">{email.trim()}</p>}
      {recoveryOnly ? sent && <button className="primary" type="button" onClick={() => window.close()}>{uiText("完成", "Done")}</button>
        : !(closed && signingIn) && <div className="login-alt">
          {signingIn && uiText('还没有账号？', "New here?")}
          <button type="button" disabled={busy} onClick={() => switchTo(signingIn ? 'register' : 'login')}>
            {signingIn ? uiText('创建账号', "Create account") : uiText('返回登录', "Back to sign-in")}
          </button>
        </div>}
    </form>
  </main>
}
