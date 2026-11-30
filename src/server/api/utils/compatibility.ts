import { SupabaseClient } from '@supabase/supabase-js'
import { chunkIds, selectAll, selectInChunks } from './chunked-select'

/**
 * Helpers shared by the admin and storefront compatibility endpoints.
 *
 * Everything here is written so the app keeps working when
 * supabase/migrations/add_phone_model_compatibility.sql has not been run yet:
 * a missing table degrades to "no compatibility data", never to an error page.
 */

export const COMPAT_TABLE_MISSING =
  'Phone model tables not found. Run supabase/migrations/add_phone_model_compatibility.sql'

/**
 * Is this error "that table/column has not been migrated yet"?
 *
 * Postgres reports 42P01 (missing table) / 42703 (missing column); PostgREST
 * reports PGRST205 for a table missing from its schema cache and PGRST204 for a
 * column missing on a write ("Could not find the 'sku' column"). All four mean
 * the same thing to us: degrade gracefully instead of failing the request.
 */
export function isMissingRelation(error: any): boolean {
  if (!error) return false
  return (
    error.code === '42P01' ||
    error.code === '42703' ||
    error.code === 'PGRST205' ||
    error.code === 'PGRST204' ||
    /does not exist/i.test(error.message || '') ||
    /could not find the .+ column/i.test(error.message || '')
  )
}

/**
 * Quality grades the shop writes into a DISPLAY's name - they say what the
 * part is made of, not which phone it fits.
 *
 *   "Samsung M02 W/F Display"   W/F = With Frame, a display grade
 *   "Samsung A32 4G Incell"     Incell = a panel type
 *
 * The phone is "Samsung M02" either way. The grade already lives on the
 * product as specs.quality, so stripping it from the MODEL name loses nothing
 * and stops one phone splitting into "M02", "M02 W/F" and "M02 Incell".
 *
 * The other parts matched to phones (battery, ribbon, charging PCB) are named
 * the same way, so their part words go too: "A50 Battery" is the phone "A50".
 */
const QUALITY_TOKENS = [
  'charging pcb',
  'charging board',
  'on off ribbon',
  'on/off ribbon',
  'on-off ribbon',
  'power ribbon',
  'ribbon',
  'pcb',
  'battery',
  'with frame',
  'w/frame',
  'w/f',
  'wf',
  'without frame',
  'no frame',
  'incell',
  'in-cell',
  'in cell',
  'amoled',
  'soft oled',
  'hard oled',
  'oled',
  'tft',
  'ips',
  'lcd',
  'service pack',
  'original',
  'oem',
  'combo',
  'folder',
  'display',
  'screen',
]

/**
 * Strip display quality grades from a phone model name.
 *
 *   "M02 W/F"      -> "M02"
 *   "10 4G W/F"    -> "10 4G"
 *   "A32 4G Incell"-> "A32 4G"
 *   "Redmi Note 8" -> "Redmi Note 8"   (unchanged)
 *
 * Returns the original text when stripping would leave nothing, so a model
 * genuinely called "Display" is never erased.
 */
export function normalizeModelName(raw: string): string {
  const original = String(raw || '').trim()
  if (!original) return ''

  let out = original
  for (const token of QUALITY_TOKENS) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Whole token only: bounded by start/end, whitespace, slash, dash or bracket.
    // "W/F" must go; the "4G" in "10 4G" and the "F" in "F62" must stay.
    out = out.replace(new RegExp(`(^|[\\s(\\[/-])${escaped}($|[\\s)\\]/-])`, 'gi'), '$1 $2')
  }

  out = out
    .replace(/\s*[/-]\s*$/g, '')
    .replace(/^\s*[/-]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  return out || original
}

/**
 * The phone a product is itself named after: brand + specs.model, cleaned the
 * way a phone model name is stored. Null when it names no phone.
 */
export function ownModelOf(product: { brand?: string | null; specs?: any }): { brand: string; name: string } | null {
  const brand = String(product.brand || '').trim()
  if (!brand || /^(other|unknown|n\/a)$/i.test(brand)) return null

  let specs = product.specs
  if (typeof specs === 'string') {
    try {
      specs = JSON.parse(specs)
    } catch {
      return null
    }
  }

  const name = normalizeModelName(stripBrandPrefix(String(specs?.model || ''), brand))
  return name && name.toLowerCase() !== 'custom' ? { brand, name } : null
}

/**
 * How a product's own name says it fits a phone, when no link says so.
 *
 *   'name'          "Samsung A50 Charging PCB" for a Samsung A50
 *   'part_of_name'  "Realme C11/C12/C15 Charging PCB" for a Realme C12
 *
 * A part_of_name match is a guess ("Note 11 (4G) / 11S" is not a Redmi 11S), so
 * callers may offer it but must never act on it unasked.
 */
export function matchOwnModel(
  product: { brand?: string | null; specs?: any },
  phone: { brand: string; name: string }
): 'name' | 'part_of_name' | null {
  const tidy = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim()
  const own = ownModelOf(product)
  const wanted = tidy(phone.name)
  if (!own || !wanted || tidy(own.brand) !== tidy(phone.brand)) return null
  if (tidy(own.name) === wanted) return 'name'

  const parts = own.name.split(/[/,|&]/).map((part) => tidy(stripBrandPrefix(part, own.brand)))
  return parts.includes(wanted) ? 'part_of_name' : null
}

/**
 * Drop a brand name the model repeats.
 *
 * The label is composed as "<brand> <model>", so a model stored as
 * "samsung A32" under Samsung prints "Samsung samsung A32" - on the picker,
 * and on a customer's bill. Only a leading whole-word repeat is removed, and
 * never when it would empty the name (a brand whose model IS the brand name).
 */
export function stripBrandPrefix(name: string, brandName?: string | null): string {
  const model = String(name || '').trim()
  const brand = String(brandName || '').trim()
  if (!model || !brand) return model

  const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const stripped = model.replace(new RegExp(`^${escaped}\\b[\\s-]*`, 'i'), '').trim()

  return stripped || model
}

/**
 * The ONE phone a shopper is allowed to be told about: his own.
 *
 * A customer must never learn that the part he is buying also fits five other
 * phones - that is the shop's business, not his. So storefront responses carry
 * `customer_model` (the phone HE asked for, when this product fits it) and
 * never the full compatible list. The admin and the till still get everything.
 */
export function pickCustomerModel(
  compatibleModels: ReturnType<typeof shapeModel>[],
  wantedModelIds: Set<string>
): ReturnType<typeof shapeModel> | null {
  if (!compatibleModels.length || wantedModelIds.size === 0) return null
  return compatibleModels.find((m) => wantedModelIds.has(m.id)) || null
}

export interface PhoneModelRow {
  id: string
  brand_id: string
  name: string
  model_code: string | null
  aliases: string[]
  is_active: boolean
  brands?: { id: string; name: string; slug: string } | null
}

/** Shape a phone_models row (with its brand join) for the client. */
export function shapeModel(row: any) {
  const brand = Array.isArray(row.brands) ? row.brands[0] : row.brands
  return {
    id: row.id,
    brand_id: row.brand_id,
    brand_name: brand?.name || '',
    brand_slug: brand?.slug || '',
    name: row.name,
    model_code: row.model_code || '',
    aliases: Array.isArray(row.aliases) ? row.aliases : [],
    is_active: row.is_active !== false,
    /** "Xiaomi Redmi Note 8" - what the pickers display. */
    label: [brand?.name, row.name].filter(Boolean).join(' '),
  }
}

const MODEL_SELECT = 'id, brand_id, name, model_code, aliases, is_active, brands:brand_id (id, name, slug)'

export { MODEL_SELECT }

interface SearchableModel {
  id: string
  /** Lower-cased haystack: "redmi 10 4g", the bare name, the code, the aliases. */
  haystacks: string[]
}

/**
 * The whole model list, briefly cached.
 *
 * The catalogue is a few hundred rows and POS search fires on every keystroke,
 * so it is read once and reused for a few seconds. A model added in the admin
 * shows up on the next refill.
 */
let modelCache: { at: number; models: SearchableModel[] } | null = null
const MODEL_CACHE_MS = 30_000

async function loadSearchableModels(supabase: SupabaseClient): Promise<SearchableModel[]> {
  if (modelCache && Date.now() - modelCache.at < MODEL_CACHE_MS) return modelCache.models

  const { data, error } = await selectAll(() =>
    supabase
      .from('phone_models')
      .select('id, name, model_code, aliases, brands:brand_id (name)')
      .order('id')
  )

  if (error) {
    if (!isMissingRelation(error)) {
      console.warn('[Compatibility] Model load failed:', error.message)
    }
    return []
  }

  const models: SearchableModel[] = (data || []).map((row: any) => {
    const brand = Array.isArray(row.brands) ? row.brands[0] : row.brands
    const brandName = brand?.name || ''
    const aliases: string[] = Array.isArray(row.aliases) ? row.aliases : []

    return {
      id: row.id,
      haystacks: [
        // The brand lives in its own column, so a cashier typing the natural
        // "Redmi 10 4G" would never match the stored name "10 4G" on its own.
        [brandName, row.name].filter(Boolean).join(' '),
        row.name || '',
        row.model_code || '',
        ...aliases.map((a) => String(a)),
      ]
        .filter(Boolean)
        .map((s) => s.toLowerCase()),
    }
  })

  modelCache = { at: Date.now(), models }
  return models
}

/**
 * Phone model ids whose brand+name / name / code / alias matches the search
 * text. Returns [] (never throws) when the tables are missing.
 *
 * Matching is done here rather than in SQL because the useful haystack spans
 * two tables (brand name + model name) and a text[] of aliases, neither of
 * which PostgREST can ILIKE across in one query.
 */
export async function findMatchingModelIds(
  supabase: SupabaseClient,
  search: string,
  limit = 200
): Promise<string[]> {
  const term = search.trim().toLowerCase()
  if (!term) return []

  try {
    const models = await loadSearchableModels(supabase)
    const ids: string[] = []

    for (const model of models) {
      if (model.haystacks.some((h) => h.includes(term))) {
        ids.push(model.id)
        if (ids.length >= limit) break
      }
    }

    return ids
  } catch (e: any) {
    console.warn('[Compatibility] Model search threw:', e?.message)
    return []
  }
}

/**
 * Product ids compatible with any of the given phone model ids.
 * Returns [] (never throws) when the tables are missing.
 */
export async function findCompatibleProductIds(
  supabase: SupabaseClient,
  phoneModelIds: string[]
): Promise<string[]> {
  if (!phoneModelIds.length) return []

  try {
    const { data, error } = await selectInChunks(phoneModelIds, (chunk) =>
      supabase
        .from('product_compatibility')
        .select('product_id, phone_model_id')
        .in('phone_model_id', chunk)
        .order('product_id')
        .order('phone_model_id')
    )

    if (error) {
      if (!isMissingRelation(error)) {
        console.warn('[Compatibility] Product lookup failed:', error.message)
      }
      return []
    }

    return Array.from(new Set(data.map((r: any) => r.product_id)))
  } catch (e: any) {
    console.warn('[Compatibility] Product lookup threw:', e?.message)
    return []
  }
}

/**
 * Compatible models for a set of products, keyed by product id.
 * Returns an empty map (never throws) when the tables are missing.
 *
 * Pass `strict` where the result will be edited and saved back: a failed read
 * must then be an error, because an empty list saved over it erases the links.
 */
export async function loadCompatibilityMap(
  supabase: SupabaseClient,
  productIds: string[],
  options: { strict?: boolean } = {}
): Promise<Map<string, ReturnType<typeof shapeModel>[]>> {
  const map = new Map<string, ReturnType<typeof shapeModel>[]>()
  if (!productIds.length) return map

  try {
    const { data, error } = await selectInChunks(productIds, (chunk) =>
      supabase
        .from('product_compatibility')
        .select(`product_id, phone_models:phone_model_id (${MODEL_SELECT})`)
        .in('product_id', chunk)
        .order('product_id')
        .order('phone_model_id')
    )

    if (error) {
      if (!isMissingRelation(error)) {
        console.warn('[Compatibility] Map load failed:', error.message)
        if (options.strict) throw new Error('Could not load the compatible phone models. Please try again.')
      }
      return map
    }

    for (const row of data) {
      const raw = Array.isArray((row as any).phone_models)
        ? (row as any).phone_models[0]
        : (row as any).phone_models
      if (!raw) continue

      const list = map.get((row as any).product_id) || []
      list.push(shapeModel(raw))
      map.set((row as any).product_id, list)
    }

    // Stable, readable order: brand then model name
    for (const list of map.values()) {
      list.sort((a, b) => a.label.localeCompare(b.label))
    }

    return map
  } catch (e: any) {
    console.warn('[Compatibility] Map load threw:', e?.message)
    if (options.strict) throw e
    return map
  }
}

/**
 * Replace a product's compatible model set with exactly `phoneModelIds`.
 *
 * Never touches products or inv_stock - only join rows. Removing a model
 * removes a relationship, it does not remove stock.
 */
export async function setProductCompatibility(
  supabase: SupabaseClient,
  productId: string,
  phoneModelIds: string[]
): Promise<{ ok: boolean; error?: string; added: number; removed: number }> {
  const wanted = Array.from(new Set(phoneModelIds.filter(Boolean)))

  const { data: existingRows, error: readError } = await supabase
    .from('product_compatibility')
    .select('phone_model_id')
    .eq('product_id', productId)

  if (readError) {
    if (isMissingRelation(readError)) {
      return { ok: false, error: COMPAT_TABLE_MISSING, added: 0, removed: 0 }
    }
    return { ok: false, error: readError.message, added: 0, removed: 0 }
  }

  const existing = new Set((existingRows || []).map((r: any) => r.phone_model_id))

  // Drop ids that no longer exist. A picker opened before a model was merged
  // away still holds the old id; without this the insert below fails on the
  // foreign key and takes the whole save with it.
  let requested = wanted
  if (wanted.length > 0) {
    const { data: liveRows, error: liveError } = await selectInChunks(wanted, (chunk) =>
      supabase.from('phone_models').select('id').in('id', chunk).order('id')
    )

    if (liveError) {
      if (isMissingRelation(liveError)) {
        return { ok: false, error: COMPAT_TABLE_MISSING, added: 0, removed: 0 }
      }
      return { ok: false, error: liveError.message, added: 0, removed: 0 }
    }

    const live = new Set((liveRows || []).map((r: any) => r.id))
    const dropped = wanted.filter((id) => !live.has(id))
    if (dropped.length > 0) {
      console.warn(
        `[Compatibility] ${dropped.length} phone model(s) no longer exist and were ignored for product ${productId}`
      )
    }
    requested = wanted.filter((id) => live.has(id))
  }

  const toAdd = requested.filter((id) => !existing.has(id))
  const toRemove = Array.from(existing).filter((id) => !requested.includes(id as string)) as string[]

  // ADD BEFORE REMOVE, always. The reverse order once cost a real link: the
  // delete committed, the insert then failed, and the product quietly came out
  // of the save fitting fewer phones than it went in with. Failing here leaves
  // the existing set exactly as it was.
  if (toAdd.length > 0) {
    const { error } = await supabase
      .from('product_compatibility')
      .upsert(
        toAdd.map((phone_model_id) => ({ product_id: productId, phone_model_id })),
        { onConflict: 'product_id,phone_model_id', ignoreDuplicates: true }
      )

    if (error) return { ok: false, error: error.message, added: 0, removed: 0 }
  }

  let removed = 0
  for (const chunk of chunkIds(toRemove)) {
    const { error } = await supabase
      .from('product_compatibility')
      .delete()
      .eq('product_id', productId)
      .in('phone_model_id', chunk)

    if (error) return { ok: false, error: error.message, added: toAdd.length, removed }
    removed += chunk.length
  }

  return { ok: true, added: toAdd.length, removed: toRemove.length }
}

/**
 * Mirror phone model names into `brands.models`.
 *
 * Two lists show the same phones in the admin panel: `phone_models` (what the
 * compatibility pickers tick) and `brands.models` (what the product form's
 * "Model" dropdown offers). A model added in one was invisible in the other,
 * so an admin who had just linked a display to "Redmi 14C" still could not
 * pick "Redmi 14C" as a product's own model.
 *
 * Every path that creates a phone model calls this, so the dropdown grows by
 * itself. Names already present are left alone (matched case-insensitively),
 * which makes it safe to call with the full list rather than only the new rows.
 *
 * Never throws: the brands table is a convenience list, and failing to extend
 * it must not fail the model that was just created.
 */
export async function addModelsToBrandCatalogue(
  supabase: SupabaseClient,
  brandId: string,
  names: string[]
): Promise<void> {
  const wanted = names.map((n) => String(n || '').trim()).filter(Boolean)
  if (!brandId || wanted.length === 0) return

  try {
    const { data, error } = await supabase
      .from('brands')
      .select('models')
      .eq('id', brandId)
      .maybeSingle()

    if (error || !data) return

    const current: string[] = Array.isArray(data.models) ? data.models.map(String) : []
    const seen = new Set(current.map((m) => m.trim().toLowerCase()))

    const additions: string[] = []
    for (const name of wanted) {
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      additions.push(name)
    }

    if (additions.length === 0) return

    // Newest first matches how the AI lookup fills this column, so a model just
    // typed in sits at the top of the dropdown instead of the bottom.
    const merged = [...additions, ...current]

    const { error: updateError } = await supabase
      .from('brands')
      .update({ models: merged, updated_at: new Date().toISOString() })
      .eq('id', brandId)

    if (updateError) {
      console.warn('[Compatibility] Could not extend brand model list:', updateError.message)
    }
  } catch (e: any) {
    console.warn('[Compatibility] Brand model mirror threw:', e?.message)
  }
}
