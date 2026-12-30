import { uiText } from '../../../bridge/locale'
import { useState } from 'react'
import { AudioLines, ImageOff, Paperclip } from 'lucide-react'
import type { MediaKind } from '../../../bridge/api'
import { Modal, Status, useLoad } from '../../ui/common'

type Props = { id: string; item: string; index: number; label: string }

function LoadMedia({ id, item, index, label, kind }: Props & { kind: MediaKind }) {
  const [reload, retry] = useState(0)
  const { value, error } = useLoad(async () => {
    const { mime, dataBase64 } = await window.desktop.media(id, item, kind, index)
    return 'data:' + mime + ';base64,' + dataBase64
  }, JSON.stringify([id, item, index, kind, reload]))
  if (!value) return <Status error={error} retry={() => retry(v => v + 1)}/>
  return kind === 'audio' ? <audio controls autoPlay controlsList="nodownload" aria-label={label} src={value}/> :
    <img alt={label} className="full-image" src={value}/>
}

// Thumbnails are fetched only for mounted items. Full-size bytes and audio
// stay out of the timeline and are released on close / virtual unmount.
export function Attachment(props: Props & { seconds?: number }) {
  const { id, item, label, index, seconds } = props
  const [show, open] = useState(false)
  const [failed, fail] = useState(false)
  const { value, error } = useLoad(async () => {
    if (seconds) return
    const { mime, dataBase64 } = await window.desktop.media(id, item, 'preview', index)
    return 'data:' + mime + ';base64,' + dataBase64
  }, JSON.stringify([id, item, index, seconds]))
  if (seconds) return show ? <LoadMedia {...props} kind="audio"/> :
    <button className="attachment" onClick={() => open(true)}><AudioLines size={16}/>{uiText("播放语音 ·", "Play voice ·")} {seconds} {uiText("秒", "s")}</button>
  return <>
    <button className="attachment" aria-label={uiText('查看图片 ', "View image ") + label} onClick={() => open(true)}>
      {failed || error ? <><ImageOff size={14}/>{label}</> : value ?
        <img src={value} alt={label} onError={() => fail(true)}/> : <><Paperclip size={14}/>{label}</>}
    </button>
    {show && <Modal label={label} close={() => open(false)}><LoadMedia {...props} kind="image"/></Modal>}
  </>
}
