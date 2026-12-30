import { uiText } from '../../../bridge/locale'
import { useEffect, useRef, useState } from 'react'
import { Mic, Square, X } from 'lucide-react'
import { encodeVoice } from '../../../client/voice'
import { explain, IconButton } from '../../ui/common'

export type Recording = { model: string; dataBase64: string }
type Capture = { stream?: MediaStream; recorder?: MediaRecorder; timer?: number }

function release(capture: Capture) {
  clearTimeout(capture.timer)
  if (capture.recorder?.state === 'recording') capture.recorder.stop()
  capture.stream?.getTracks().forEach(track => track.stop())
}

async function encode(data: Blob) {
  const context = new OfflineAudioContext(1, 720000, 24000)
  const decoded = await context.decodeAudioData(await data.arrayBuffer())
  const bytes = encodeVoice(decoded.getChannelData(0))
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary)
}

export function VoiceRecorder({ id, disabled, busy, onBusy, finish, fail }: {
  id: string; disabled: boolean; busy: boolean; onBusy: (v: boolean) => void
  finish: (v: Recording) => void; fail: (v: string) => void
}) {
  const current = useRef<Capture | null>(null)
  const controls = useRef<HTMLSpanElement>(null)
  const [recording, record] = useState(false)
  function cancel() {
    const previous = current.current
    current.current = null
    if (previous) release(previous)
    onBusy(false)
    record(false)
  }
  useEffect(() => {
    function hidden() { if (document.hidden && current.current) cancel() }
    document.addEventListener('visibilitychange', hidden)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      if (current.current) cancel()
    }
  }, [id])
  useEffect(() => {
    if (!busy || !controls.current) return
    const observer = new IntersectionObserver(entries => {
      if (current.current && entries.some(entry => !entry.isIntersecting)) cancel()
    })
    observer.observe(controls.current)
    return () => observer.disconnect()
  }, [busy])
  async function start() {
    if (current.current || disabled) return
    const capture: Capture = {}
    current.current = capture
    onBusy(true)
    fail('')
    try {
      const model = await window.desktop.prepareVoice(id)
      if (current.current !== capture) return
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false })
      capture.stream = stream
      if (current.current !== capture) return release(capture)
      const recorder = new MediaRecorder(stream)
      capture.recorder = recorder
      const chunks: Blob[] = []
      recorder.ondataavailable = event => chunks.push(event.data)
      recorder.onerror = () => { if (current.current === capture) { cancel(); fail(uiText('录音失败，请检查输入设备。', "Recording failed. Check the input device.")) } }
      recorder.onstop = async () => {
        if (current.current !== capture) return
        release(capture)
        record(false)
        try {
          const dataBase64 = await encode(new Blob(chunks, { type: recorder.mimeType }))
          if (current.current === capture) finish({ model, dataBase64 })
        } catch { if (current.current === capture) fail(uiText('请录制 0.25 到 30 秒的语音。', "Record between 0.25 and 30 seconds.")) }
        finally { if (current.current === capture) cancel() }
      }
      recorder.start()
      record(true)
      capture.timer = window.setTimeout(() => release(capture), 30000)
    } catch (e) {
      if (current.current !== capture) return
      cancel()
      fail(e instanceof DOMException ? uiText('麦克风不可用，请检查系统权限和输入设备。', "Microphone unavailable. Check permissions and the input device.") : explain(e))
    }
  }
  return busy ? <span ref={controls} className="record-controls">
    {recording ? <button className="record-stop" onClick={() => current.current && release(current.current)}>
      <Square size={11} fill="currentColor"/>{uiText("结束录音", "Finish recording")}</button> : <small role="status">{uiText("处理中", "Processing")}</small>}
    <IconButton label={uiText("取消录音", "Cancel recording")} onClick={cancel}><X size={14}/></IconButton>
  </span> : <IconButton label={uiText("录制语音", "Record a voice message")} disabled={disabled} onClick={start}><Mic size={16}/></IconButton>
}
