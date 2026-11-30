import { phoneModelsService, type CategoryScope, type PhoneModel } from "@/lib/supabase/services/phone-models"

/**
 * One tickable line in a compatible-models list.
 *
 * `model` is null for a phone that products of the category are named after but
 * nobody has added to the phone model list; ticking it adds it.
 */
export interface ModelOption {
  key: string
  model: PhoneModel | null
  brand: string
  name: string
  label: string
}

const keyOf = (brand: string, name: string) => `${brand} ${name}`.toLowerCase().replace(/\s+/g, " ").trim()

/**
 * The models to offer for one category, and no others: a Charging PCB lists PCB
 * models, a battery lists battery models.
 *
 * `alsoIds` are offered whatever their category - what is already ticked must
 * stay visible, or hiding it would look like data loss.
 */
export function modelOptions(
  models: PhoneModel[],
  scope: Pick<CategoryScope, "model_ids" | "own_models"> | undefined,
  alsoIds: Iterable<string> = []
): ModelOption[] {
  const wanted = new Set([...(scope?.model_ids || []), ...alsoIds])
  const byKey = new Map(models.map((model) => [keyOf(model.brand_name, model.name), model]))
  const options = new Map<string, ModelOption>()

  const add = (model: PhoneModel) =>
    options.set(model.id, { key: model.id, model, brand: model.brand_name, name: model.name, label: model.label })

  for (const model of models) if (wanted.has(model.id)) add(model)

  // One spelling per brand, so the brand filter never lists "itel" and "Itel".
  const brandNames = new Map(models.map((model) => [model.brand_name.toLowerCase(), model.brand_name]))

  for (const own of scope?.own_models || []) {
    const key = keyOf(own.brand, own.name)
    const existing = byKey.get(key)
    if (existing) {
      add(existing)
      continue
    }
    const brand = brandNames.get(own.brand.trim().toLowerCase()) || own.brand.trim()
    const name = own.name.trim()
    options.set(`new:${key}`, { key: `new:${key}`, model: null, brand, name, label: `${brand} ${name}` })
  }

  return Array.from(options.values()).sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" })
  )
}

export function optionMatches(option: ModelOption, search: string): boolean {
  const term = search.trim().toLowerCase()
  if (!term) return true
  const { model } = option
  return [option.label, option.name, model?.model_code || "", ...(model?.aliases || [])].some((text) =>
    text.toLowerCase().includes(term)
  )
}

/**
 * The phone models behind these options, adding the ones that are only names so
 * far. Adding reuses an existing model of the same name, so it never duplicates.
 */
export async function modelsForOptions(options: ModelOption[]): Promise<PhoneModel[]> {
  const found = options.flatMap((option) => (option.model ? [option.model] : []))
  const missing = options.filter((option) => !option.model)

  if (missing.length === 1) {
    found.push(await phoneModelsService.create({ brand: missing[0].brand, name: missing[0].name }))
    return found
  }

  const brands = Array.from(new Set(missing.map((option) => option.brand)))
  for (const brand of brands) {
    const names = missing.filter((option) => option.brand === brand).map((option) => option.name)
    const wanted = new Set(names.map((name) => name.toLowerCase()))
    const models = await phoneModelsService.bulkCreate({ brand, names })
    found.push(...models.filter((model) => wanted.has(model.name.toLowerCase())))
  }
  return found
}

/**
 * Names to suggest while typing a new model: phones of that brand the shop
 * already knows but this category does not list. Picking one avoids a second
 * spelling of the same phone ("Note 10pro" beside "Note 10 Pro").
 */
export function suggestedNames(models: PhoneModel[], listed: ModelOption[], brand: string, extra: string[] = []): string[] {
  const shown = new Set(listed.map((option) => keyOf(option.brand, option.name)))
  const names = new Map<string, string>()
  const ofBrand = models.filter((model) => model.brand_name.toLowerCase() === brand.trim().toLowerCase())
  for (const name of [...ofBrand.map((model) => model.name), ...extra]) {
    if (!shown.has(keyOf(brand, name))) names.set(name.toLowerCase(), name)
  }
  return Array.from(names.values()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}
