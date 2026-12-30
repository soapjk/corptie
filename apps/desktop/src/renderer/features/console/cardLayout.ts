export type Cell = { x:number; y:number }
export type Positions = Record<string,Cell>

export function positions(saved:string|null):Positions {
  const valid:Positions = Object.create(null)
  try {
    for (const [id,p] of Object.entries(JSON.parse(saved || '{}') as Positions).slice(-2000)) {
      if (p && Number.isInteger(p.x) && Number.isInteger(p.y) && p.x >= 0 && p.y >= 0 && p.x <= 128 && p.y <= 20000)
        valid[id] = { x:p.x, y:p.y }
    }
  } catch { /* Invalid view preferences do not affect project data. */ }
  return valid
}

// Reserve explicit locations first. One linear pass fills the unoccupied
// cells with the remaining projects in the user's selected sort order.
export function arrange(keys:string[], preferred:Positions, columns:number) {
  const occupied = new Set<string>()
  const placed = new Map<string,Cell>()
  const reserve = (key:string, cell:Cell) => {
    const slot = cell.x + '/' + cell.y
    if (occupied.has(slot)) return false
    occupied.add(slot)
    placed.set(key,cell)
    return true
  }
  for (const key of keys) if (Object.hasOwn(preferred,key)) reserve(key,preferred[key])
  let n = 0
  for (const key of keys) if (!placed.has(key)) {
    while (!reserve(key,{ x:n % columns, y:Math.floor(n / columns) })) n++
    n++
  }
  return placed
}
