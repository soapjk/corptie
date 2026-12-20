import { useEffect, useRef, type PointerEvent } from 'react'
import { column } from './layout'

export function Split({ name, width, min, max, change }: {
  name: string; width: number; min: number; max: number; change: (value: number) => void
}) {
  const start = useRef<{ x: number; width: number } | undefined>(undefined)
  const frame = useRef<number>(0)
  useEffect(() => () => {
    cancelAnimationFrame(frame.current)
    if (start.current) document.body.classList.remove('resizing')
  }, [])
  function drag(event: PointerEvent) {
    if (!start.current) return
    const target = column(start.current.width + event.clientX - start.current.x, min, max)
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => change(target))
  }
  return <div className="separator" role="separator" aria-label={name} aria-orientation="vertical"
    tabIndex={0} aria-valuemin={0} aria-valuemax={max} aria-valuenow={width}
    onPointerDown={e => {
      if (e.button !== 0) return
      e.currentTarget.setPointerCapture(e.pointerId)
      start.current = { x: e.clientX, width }
      document.body.classList.add('resizing')
    }} onPointerMove={drag} onPointerUp={e => {
      drag(e); start.current = undefined; document.body.classList.remove('resizing')
    }} onLostPointerCapture={() => {
      if (!start.current) return
      cancelAnimationFrame(frame.current)
      change(start.current.width); start.current = undefined; document.body.classList.remove('resizing')
    }} onKeyDown={e => {
      if (!['Home','End','ArrowRight','ArrowLeft','Enter'].includes(e.key)) return
      e.preventDefault()
      if (e.key === 'Enter') change(width ? 0 : Math.min(min, max))
      if (e.key === 'Home') change(0)
      if (e.key === 'End') change(max)
      if (e.key === 'ArrowRight') change(width ? Math.min(max, width + 16) : Math.min(min, max))
      if (e.key === 'ArrowLeft') change(width <= min ? 0 : Math.max(min, width - 16))
    }}/>
}
