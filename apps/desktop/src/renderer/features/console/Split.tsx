import { useEffect, useRef, type PointerEvent } from 'react'
import { column } from './layout'

export function Split({ name, controls, width, min, max, change }: {
  name: string; controls: string; width: number; min: number; max: number; change: (value: number) => void
}) {
  const start = useRef<{ x: number; width: number } | undefined>(undefined)
  const frame = useRef<number>(0)
  useEffect(() => () => {
    cancelAnimationFrame(frame.current)
    if (start.current) document.body.classList.remove('resizing')
  }, [])
  function drag(event: PointerEvent, finish = false) {
    if (!start.current) return
    const target = column(start.current.width + event.clientX - start.current.x, min, max)
    cancelAnimationFrame(frame.current)
    // The last drag position must not overwrite a subsequent keyboard resize.
    if (finish) change(target)
    else frame.current = requestAnimationFrame(() => change(target))
  }
  return <div className="separator" role="separator" aria-label={name} aria-orientation="vertical"
    tabIndex={0} aria-controls={controls} aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    onPointerDown={e => {
      if (e.button !== 0 || !e.isPrimary) return
      e.currentTarget.setPointerCapture(e.pointerId)
      start.current = { x: e.clientX, width }
      document.body.classList.add('resizing')
    }} onPointerMove={e => drag(e)} onPointerUp={e => {
      drag(e, true); start.current = undefined; document.body.classList.remove('resizing')
    }} onLostPointerCapture={() => {
      if (!start.current) return
      cancelAnimationFrame(frame.current)
      change(start.current.width); start.current = undefined; document.body.classList.remove('resizing')
    }} onKeyDown={e => {
      if (!['Home','End','ArrowRight','ArrowLeft'].includes(e.key)) return
      e.preventDefault()
      if (e.key === 'Home') change(min)
      if (e.key === 'End') change(max)
      if (e.key === 'ArrowRight') change(Math.min(max, width + 16))
      if (e.key === 'ArrowLeft') change(Math.max(min, width - 16))
    }}/>
}
