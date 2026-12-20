// A family starts at a random hue. Allocate once per visible device, outside
// list ordering so that searching and selecting don't change an existing color.
const families = new Map<string, { hue: number; colors: Map<string, string> }>()

export function deviceColor(id: string, icon: string) {
  let family = families.get(icon)
  if (!family) {
    family = { hue: Math.random(), colors: new Map() }
    families.set(icon, family)
  }
  const existing = family.colors.get(id)
  if (existing) return existing
  const color = `hsl(${family.hue * 360} 67% 54%)`
  family.hue = (family.hue + 0.381966) % 1
  if (family.colors.size >= 512) family.colors.delete(family.colors.keys().next().value!)
  family.colors.set(id, color)
  return color
}
