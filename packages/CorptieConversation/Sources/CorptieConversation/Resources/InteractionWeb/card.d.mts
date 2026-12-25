import type { Card, RecordReply, RecordRequest, RecordState } from '../../../../../../apps/desktop/src/bridge/interaction'
export function mountInteraction(element: HTMLElement, spec:Card['spec'],
  request:(event:RecordRequest['event'])=>Promise<RecordReply>): {
    receive(state:RecordState):void
    refresh():void
    offline():void
    dispose():void
  }
