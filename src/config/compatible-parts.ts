/**
 * The spare parts that are matched to phones: one product can fit many models.
 *
 * Recognised by category slug rather than a fixed id, so a category keeps
 * working however it was created ("battery", "batteries", "battery-main").
 * A power bank is not a battery here - its slug never says so.
 */
export const COMPATIBLE_PARTS = [
  {
    key: "display",
    label: "Display",
    plural: "Displays",
    category: /display|lcd|screen/i,
    name: /display|lcd|screen/i,
  },
  {
    key: "battery",
    label: "Battery",
    plural: "Batteries",
    category: /\bbatter(y|ies)\b/i,
    name: /\bbatter(y|ies)\b/i,
  },
  {
    key: "on-off-ribbon",
    label: "On Off Ribbon",
    plural: "On Off Ribbons",
    category: /\bon[\s/_-]*off\b/i,
    name: /\bon[\s/_-]*off\b.*\bribbon\b/i,
  },
  {
    key: "charging-pcb",
    label: "Charging PCB",
    plural: "Charging PCBs",
    category: /\bcharging[\s_-]*(pcb|board)\b/i,
    name: /\bcharging[\s_-]*(pcb|board)\b/i,
  },
] as const

export type CompatiblePart = (typeof COMPATIBLE_PARTS)[number]
export type CompatiblePartKey = CompatiblePart["key"]

/**
 * Which of these parts a product is, or null when it is not one of them.
 *
 * The category decides. The name is only read when there is no category, and
 * for displays, which the catalogue has always also recognised by name.
 */
export function compatiblePartOf(name?: string | null, category?: string | null): CompatiblePart | null {
  const inCategory = String(category || "").trim()
  const called = String(name || "").trim()

  if (inCategory) {
    const byCategory = COMPATIBLE_PARTS.find((part) => part.category.test(inCategory))
    if (byCategory) return byCategory
    const display = COMPATIBLE_PARTS[0]
    return display.name.test(called) ? display : null
  }

  return COMPATIBLE_PARTS.find((part) => part.name.test(called)) || null
}
