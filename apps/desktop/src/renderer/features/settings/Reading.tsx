import { useEffect, useState } from 'react'

const options = {
  size: { title:'会话字号', choices:{small:'小号', normal:'标准', large:'大号'} },
  width: { title:'会话宽度', choices:{normal:'标准', wide:'加宽'} },
  background: { title:'管理页背景', choices:{normal:'默认', muted:'柔灰'} }
}
type Field = keyof typeof options
type Reading = Record<Field,string>
const fields = Object.keys(options) as Field[]
const storageKey = 'ui.reading'
function saved(): Reading {
  const result:Reading = {size:'normal',width:'normal',background:'normal'}
  try {
    const data:unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (data && typeof data==='object') {
      for (const key of fields) {
        const value = (data as Record<string,unknown>)[key]
        if (typeof value==='string' && Object.hasOwn(options[key].choices,value)) result[key]=value
      }
    }
  } catch { /* Ignore invalid local preferences. */ }
  return result
}

function apply(values:Reading) {
  const root = document.documentElement.dataset
  root.readingSize = values.size
  root.readingWidth = values.width
  root.pageBackground = values.background
}

// One listener per window, including floating conversations. Message rows
// inherit their typography without subscribing to preference changes.
export function useReadingAppearance() {
  useEffect(()=>{
    apply(saved())
    const update = (event:StorageEvent)=>{
      if (event.key===storageKey || event.key===null) apply(saved())
    }
    window.addEventListener('storage',update)
    return ()=>window.removeEventListener('storage',update)
  },[])
}

export const comparisonNames={vscode:'Visual Studio Code','beyond-compare':'Beyond Compare'} as const
type Comparison=keyof typeof comparisonNames
const comparisonKey='ui.comparisonTool'
export function comparisonTool():Comparison {
  try { if(localStorage.getItem(comparisonKey)==='beyond-compare')return 'beyond-compare' }
  catch { /* The default can still be used. */ }
  return 'vscode'
}

export function ComparisonSettings() {
  const [tool,choose]=useState(comparisonTool)
  const [failed,fail]=useState(false)
  function select(value:Comparison) {
    try {localStorage.setItem(comparisonKey,value);choose(value);fail(false)}
    catch {fail(true)}
  }
  return <section><div><strong>代码比较工具</strong><span>用于审阅本机会话中已核对的文件副本。</span>
    {failed && <span role="alert">无法保存工具选择。</span>}</div>
    <div className="segmented" role="group" aria-label="代码比较工具">
      {(Object.keys(comparisonNames) as Comparison[]).map(key=>
        <button type="button" key={key} aria-pressed={key===tool} onClick={()=>select(key)}>{comparisonNames[key]}</button>)}
    </div></section>
}

export function ReadingSettings() {
  const [current, setCurrent] = useState(saved)
  const [failed, setFailed] = useState(false)
  function choose(key:Field,value:string) {
    const next = {...current,[key]:value}
    try { localStorage.setItem(storageKey,JSON.stringify(next)) }
    catch { setFailed(true);return }
    setFailed(false)
    apply(next)
    setCurrent(next)
  }
  return <>
    {fields.map(key=><section key={key}>{options[key].title}
      <div className="segmented" role="group" aria-label={options[key].title}>
        {Object.entries(options[key].choices).map(([value,label])=>
          <button key={value} type="button" aria-pressed={current[key]===value}
            onClick={()=>choose(key,value)}>{label}</button>)}
      </div>
    </section>)}
    {failed && <p role="alert">未能保存外观设置，请重试。</p>}
  </>
}
