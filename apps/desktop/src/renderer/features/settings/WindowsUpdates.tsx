import {useEffect, useState} from 'react'
import type {UpdateInput, UpdateState} from '../../../main/windowsUpdate'
import {uiText} from '../../../bridge/locale'
import {explain} from '../../ui/common'

export function WindowsUpdates() {
  const [result,set]=useState<UpdateState>()
  const [busy,wait]=useState(false)
  const [error,fail]=useState('')
  useEffect(()=>{
    let active=true
    void window.desktop.windowsUpdate({op:'status'}).then(
      state=>{if(active)set(state)},error=>{if(active)fail(explain(error))})
    return ()=>{active=false}
  },[])
  async function request(input:UpdateInput) {
    wait(true)
    fail('')
    try {set(await window.desktop.windowsUpdate(input))}
    catch (error) {fail(explain(error));set({state:'ready'})}
    finally {wait(false)}
  }
  const offer=result?.state==='available' ? result : undefined
  const status=busy ? offer ? uiText('正在准备安装…','Preparing installation…') : uiText('正在检查更新…','Checking for updates…')
    : offer ? offer.version+' · '+Math.ceil(offer.bytes/1048576)+' MiB'
    : result?.state==='unconfigured' ? uiText('此安装版未配置受信任的更新来源。','No trusted update source is configured for this installation.')
    : result?.state==='current' ? uiText('已是最新版本。','Up to date.')
    : result?.state==='cancelled' ? uiText('安装已取消。','Installation cancelled.')
    : result?.state==='started' ? uiText('已启动安装程序。','Setup started.') : ''
  return <div className="group">
    <section>
      <div><strong>{uiText('Windows 桌面端更新','Windows desktop updates')}</strong>
        {status && <span role="status">{status}</span>}
        {error && <span role="alert">{error}</span>}
      </div>
      {result && !['unconfigured','started'].includes(result.state) &&
        <button disabled={busy} onClick={()=>void request({op:'check'})}>{uiText('检查更新','Check for updates')}</button>}
      {offer && <button className="primary" disabled={busy}
        onClick={()=>void request({op:'install',confirmed:true,token:offer.token})}>{uiText('下载并安装','Download and install')}</button>}
    </section>
  </div>
}
