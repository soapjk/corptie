export const readingWidth = 760
export const inset = 20
export const detailWidth = 324
export const dockAt = readingWidth + inset * 2 + detailWidth
export function docked(width: number, previous?: boolean) {
  return width >= dockAt + (previous === false ? 24 : 0)
}
export function column(value: number, min: number, max: number) {
  if (value < min / 2 || max < min) return 0
  return Math.round(Math.min(max, Math.max(min, value)))
}
// MainWindowMinimumSizePolicy and ConsoleSplitController on macOS.
export const sidebar = { min: 189, initial: 284, max: 900 }
export function sidebarLimit(width: number) {
  return Math.max(0, Math.min(sidebar.max, width - 64 - 360))
}
export function fit(preferred: number, width: number) {
  return column(preferred, sidebar.min, sidebarLimit(width))
}
