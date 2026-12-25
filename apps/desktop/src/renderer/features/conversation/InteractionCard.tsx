import { useEffect, useRef } from 'react'
import type { Card } from '../../../bridge/interaction'
import { mountInteraction } from '../../../../../../packages/CorptieConversation/Sources/CorptieConversation/Resources/InteractionWeb/card.mjs'

export default function InteractionCard({id,messageId,card,live}: {id:string;messageId:string;card:Card;live:boolean}) {
  const root = useRef<HTMLDivElement>(null)
  const view = useRef<ReturnType<typeof mountInteraction> | null>(null)
  const online = useRef(live)
  useEffect(() => {
    if (!root.current) return
    const instance = mountInteraction(root.current,card.spec, async event => {
      if (!online.current && ['save','submit','read'].includes(event.kind)) throw {code:'OFFLINE',rejected:true}
      const reply = await window.desktop.recordInteraction(id,{messageId,definitionKey:card.definitionKey,event})
      if (reply.code) throw reply
      return reply
    })
    view.current = instance
    const off = window.desktop.onEvent(e => {
      if (e.kind !== 'feed' || e.value.sessionId !== id) return
      const state = e.value.interactionState
      if (state?.messageId === messageId && state.definitionKey === card.definitionKey) instance.receive(state)
    })
    return () => { off(); instance.dispose(); view.current = null }
  },[id,messageId,card.definitionKey,card.spec.presentation])
  useEffect(() => {
    if (online.current === live) return
    online.current = live
    if (live) view.current?.refresh()
    else view.current?.offline()
  },[live])
  return <div ref={root} className="interaction-card"/>
}
