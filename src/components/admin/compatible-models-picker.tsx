"use client"

import { useCallback, useEffect, useId, useMemo, useState } from "react"
import { Check, Loader2, Plus, Search, Smartphone, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  modelOptions,
  modelsForOptions,
  optionMatches,
  suggestedNames,
  type ModelOption,
} from "@/lib/phone-model-options"
import { phoneModelsService, type CategoryScope, type PhoneModel } from "@/lib/supabase/services/phone-models"
import { toast } from "sonner"

/**
 * "Compatible Phone Models" section of the product form.
 *
 * One physical product (Display A, SKU DSP001, stock 5) is ticked against as
 * many phone models as it fits. Ticking ten models creates ten relationship
 * rows - it does NOT create ten products and does NOT multiply the stock.
 *
 * Every category has its own list: a Charging PCB offers PCB models only, a
 * battery offers battery models only. The lists are loaded once and filtered in
 * the browser, so ticking twenty models is twenty clicks and no round trips.
 */

interface CompatibleModelsPickerProps {
  /** Models currently attached to the product. */
  value: PhoneModel[]
  onChange: (models: PhoneModel[]) => void
  /** Category slug of the product; its models are the ones listed. */
  category: string
  categoryName?: string
  /** The product's own brand - used to pre-filter and to seed new models. */
  brand?: string
  /** The phone the product is named after, offered even if it is the first of its category. */
  ownModel?: string
  /** Every brand a new phone model can be filed under. */
  brands?: string[]
  /** Model names known for the brand, offered as a one-click bulk import. */
  brandModelSuggestions?: string[]
  /**
   * Fired for every model this picker adds to the catalogue, so the form's own
   * "Model" dropdown offers it immediately instead of only after a reopen.
   */
  onModelsCreated?: (brand: string, names: string[]) => void
  disabled?: boolean
}

export default function CompatibleModelsPicker({
  value,
  onChange,
  category,
  categoryName,
  brand,
  ownModel,
  brands = [],
  brandModelSuggestions = [],
  onModelsCreated,
  disabled = false,
}: CompatibleModelsPickerProps) {
  const listId = useId()
  const [allModels, setAllModels] = useState<PhoneModel[]>([])
  const [scopes, setScopes] = useState<CategoryScope[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [search, setSearch] = useState("")
  /** null follows the product's own brand until the admin picks a filter. */
  const [brandFilter, setBrandFilter] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newModelBrand, setNewModelBrand] = useState<string | null>(null)
  const [newModelName, setNewModelName] = useState("")
  const [newModelCode, setNewModelCode] = useState("")
  const [showAddModel, setShowAddModel] = useState(false)
  const [tableMissing, setTableMissing] = useState(false)
  /** Models added or imported here, listed until the form closes or the category changes. */
  const [addedIds, setAddedIds] = useState<string[]>([])

  const busy = disabled || creating || importing
  const partName = (categoryName || "").trim()
  const isDisplay = /display/i.test(category)

  const selectedIds = useMemo(() => new Set(value.map((m) => m.id)), [value])

  const loadModels = useCallback(async () => {
    setLoading(true)
    setLoadFailed(false)
    try {
      const [models, categoryScopes] = await Promise.all([
        phoneModelsService.getAll({ limit: 2000 }),
        phoneModelsService.getCategoryScopes(),
      ])
      const listsModels = categoryScopes?.some((scope) => scope.model_ids.length > 0)
      // Listing every phone instead would mix the categories up, so say so.
      if (!categoryScopes || (models.length === 0 && listsModels)) {
        setLoadFailed(true)
        return
      }
      setAllModels(models)
      setScopes(categoryScopes)
      setTableMissing(false)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadModels()
  }, [loadModels])

  useEffect(() => {
    setAddedIds([])
    setSearch("")
    setBrandFilter(null)
    setShowAddModel(false)
  }, [category])

  const options = useMemo(() => {
    const scope = scopes.find((s) => s.slug === category)
    const own = (ownModel || "").trim()
    const ownModels = [...(scope?.own_models || []), ...(brand && own ? [{ brand, name: own }] : [])]
    return modelOptions(allModels, { model_ids: scope?.model_ids || [], own_models: ownModels }, [
      ...selectedIds,
      ...addedIds,
    ])
  }, [allModels, scopes, category, brand, ownModel, selectedIds, addedIds])

  const brandOptions = useMemo(
    () => Array.from(new Set(options.map((option) => option.brand))).sort((a, b) => a.localeCompare(b)),
    [options]
  )

  // Follow the product's own brand, which is the common case (a Xiaomi display
  // fitting several Redmi models), unless this category has none of that brand.
  const shownBrand =
    brandOptions.find((name) => name.toLowerCase() === (brandFilter ?? brand ?? "").toLowerCase()) || ""

  const visibleOptions = useMemo(
    () =>
      options
        .filter((option) => (!shownBrand || option.brand === shownBrand) && optionMatches(option, search))
        .slice(0, 400),
    [options, shownBrand, search]
  )

  const modelBrands = useMemo(() => {
    const names = new Map<string, string>()
    for (const name of [...brands, ...allModels.map((m) => m.brand_name), brand || ""]) {
      const clean = name.trim()
      if (clean && !names.has(clean.toLowerCase())) names.set(clean.toLowerCase(), clean)
    }
    return Array.from(names.values()).sort((a, b) => a.localeCompare(b))
  }, [brands, allModels, brand])

  const formBrand = newModelBrand ?? brand ?? ""
  const nameSuggestions = useMemo(
    () =>
      suggestedNames(
        allModels,
        options,
        formBrand,
        formBrand.toLowerCase() === (brand || "").toLowerCase() ? brandModelSuggestions : []
      ),
    [allModels, options, formBrand, brand, brandModelSuggestions]
  )

  const remember = (models: PhoneModel[]) => {
    setAllModels((prev) => {
      const byId = new Map(prev.map((m) => [m.id, m]))
      for (const model of models) byId.set(model.id, model)
      return Array.from(byId.values())
    })
    setAddedIds((prev) => Array.from(new Set([...prev, ...models.map((m) => m.id)])))
    const byBrand = new Map<string, string[]>()
    for (const model of models) byBrand.set(model.brand_name, [...(byBrand.get(model.brand_name) || []), model.name])
    for (const [name, names] of byBrand) onModelsCreated?.(name, names)
  }

  const failed = (error: any, fallback: string) => {
    if (String(error?.message || "").includes("Phone model tables not found")) setTableMissing(true)
    toast.error(error?.message || fallback)
  }

  const tick = async (chosen: ModelOption[]) => {
    if (busy || chosen.length === 0) return

    let models: PhoneModel[]
    if (chosen.every((option) => option.model)) {
      models = chosen.map((option) => option.model as PhoneModel)
    } else {
      setCreating(true)
      try {
        models = await modelsForOptions(chosen)
        remember(models)
      } catch (error: any) {
        failed(error, "Could not add the phone model")
        return
      } finally {
        setCreating(false)
      }
    }

    const additions = models.filter((m) => !selectedIds.has(m.id))
    if (additions.length > 0) onChange([...value, ...additions])
  }

  const untick = (modelId: string) => {
    if (busy) return
    onChange(value.filter((m) => m.id !== modelId))
  }

  /**
   * Turn the brand's known model names into real phone_models rows in one call.
   * Existing models are reused, so pressing this twice adds nothing.
   */
  const importBrandModels = async () => {
    if (!brand || brandModelSuggestions.length === 0) return

    setImporting(true)
    try {
      const wanted = new Set(brandModelSuggestions.map((name) => name.trim().toLowerCase()))
      const all = await phoneModelsService.bulkCreate({ brand, names: brandModelSuggestions })
      const models = all.filter((m) => wanted.has(m.name.toLowerCase()))
      remember(models)
      setBrandFilter(brand)
      toast.success(`${brand}: ${models.length} models available to tick`)
    } catch (error: any) {
      failed(error, "Could not import models")
    } finally {
      setImporting(false)
    }
  }

  /** Add a model this category does not list yet, then tick it immediately. */
  const addModel = async () => {
    const name = newModelName.trim()
    if (!name) {
      toast.error("Enter the model name")
      return
    }
    if (!formBrand) {
      toast.error("Select the phone brand first")
      return
    }

    setCreating(true)
    try {
      const model = await phoneModelsService.create({
        brand: formBrand,
        name,
        modelCode: newModelCode.trim() || undefined,
      })

      remember([model])
      if (!selectedIds.has(model.id)) onChange([...value, model])

      setNewModelName("")
      setNewModelCode("")
      setShowAddModel(false)
      toast.success(`${model.label} added${partName ? ` to the ${partName} models` : ""}`)
    } catch (error: any) {
      failed(error, "Could not add model")
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h3 className="text-lg font-semibold flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-primary" />
            Compatible Phone Models
          </h3>
          <p className="text-xs text-muted-foreground mt-1">
            Tick every phone this one part fits. This does not create extra products and does not
            change the stock - it stays one product with one stock count.
            {partName && category ? ` Only ${partName} models are listed.` : ""}
          </p>
        </div>
        <span className="text-sm font-semibold whitespace-nowrap">
          {value.length} selected
        </span>
      </div>

      {tableMissing && (
        <div className="text-xs p-3 rounded-lg bg-destructive/10 text-destructive">
          Phone model tables are missing. Run
          <code className="mx-1">supabase/migrations/add_phone_model_compatibility.sql</code>
          in the Supabase SQL editor, then reopen this product.
        </div>
      )}

      {/* Selected models */}
      {value.length > 0 && (
        <div className="flex flex-wrap gap-2 p-3 rounded-lg bg-muted">
          {value.map((model) => (
            <span
              key={model.id}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-background border border-border text-xs font-medium"
            >
              {model.label}
              <button
                type="button"
                onClick={() => untick(model.id)}
                disabled={busy}
                className="text-muted-foreground hover:text-destructive transition-colors"
                aria-label={`Remove ${model.label}`}
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
          <button
            type="button"
            onClick={() => onChange([])}
            disabled={busy}
            className="text-xs text-muted-foreground hover:text-destructive underline ml-1"
          >
            Clear all
          </button>
        </div>
      )}

      {!category ? (
        <div className="p-6 text-center text-sm text-muted-foreground border border-border rounded-lg">
          Select the category first. Each category lists its own models.
        </div>
      ) : loadFailed ? (
        <div className="p-6 text-center text-sm text-muted-foreground border border-border rounded-lg space-y-3">
          <p>Could not load the phone models.</p>
          <Button type="button" variant="outline" size="sm" onClick={loadModels} disabled={disabled}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          {/* Search + brand filter */}
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2">
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={partName ? `Search ${partName} models...` : "Search model, code or alias..."}
                className="pl-9"
                disabled={disabled}
              />
            </div>
            <select
              value={shownBrand}
              onChange={(e) => setBrandFilter(e.target.value)}
              className="px-3 py-2 border border-border rounded-lg bg-background text-sm"
              disabled={disabled}
              aria-label="Filter models by brand"
            >
              <option value="">All brands</option>
              {brandOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>

          {/* Bulk helpers */}
          <div className="flex flex-wrap gap-2">
            {isDisplay && brand && brandModelSuggestions.length > 0 && (
              <Button type="button" variant="outline" size="sm" onClick={importBrandModels} disabled={busy}>
                {importing ? (
                  <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
                ) : (
                  <Plus className="w-3.5 h-3.5 mr-1.5" />
                )}
                Import {brandModelSuggestions.length} {brand} models
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => tick(visibleOptions)}
              disabled={busy || visibleOptions.length === 0}
            >
              <Check className="w-3.5 h-3.5 mr-1.5" />
              Select all shown ({visibleOptions.length})
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShowAddModel((prev) => !prev)}
              disabled={busy}
            >
              <Plus className="w-3.5 h-3.5 mr-1.5" />
              New model
            </Button>
          </div>

          {showAddModel && (
            <div className="grid grid-cols-1 sm:grid-cols-[auto_1fr_1fr_auto] gap-2 p-3 rounded-lg border border-border">
              <select
                value={formBrand}
                onChange={(e) => setNewModelBrand(e.target.value)}
                className="px-3 py-2 border border-border rounded-lg bg-background text-sm"
                disabled={busy}
                aria-label="Brand of the new phone model"
              >
                <option value="">Brand...</option>
                {modelBrands.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              <Input
                type="text"
                value={newModelName}
                onChange={(e) => setNewModelName(e.target.value)}
                placeholder={formBrand ? `Model name (e.g. Redmi Note 8)` : "Select a brand first"}
                disabled={busy || !formBrand}
                list={listId}
                autoComplete="off"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    addModel()
                  }
                }}
              />
              <datalist id={listId}>
                {nameSuggestions.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <Input
                type="text"
                value={newModelCode}
                onChange={(e) => setNewModelCode(e.target.value)}
                placeholder="Model code (optional, e.g. M1908C3JG)"
                disabled={busy || !formBrand}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    addModel()
                  }
                }}
              />
              <Button type="button" size="sm" onClick={addModel} disabled={busy || !formBrand}>
                {creating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Add"}
              </Button>
            </div>
          )}

          {/* Model list */}
          <div className="border border-border rounded-lg max-h-64 overflow-y-auto">
            {loading ? (
              <div className="p-6 flex items-center justify-center text-sm text-muted-foreground">
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Loading phone models...
              </div>
            ) : visibleOptions.length === 0 ? (
              <div className="p-6 text-center text-sm text-muted-foreground">
                {options.length === 0
                  ? `No ${partName ? `${partName} ` : ""}models yet. Use "New model" to add the first one.`
                  : `No ${partName ? `${partName} ` : ""}model matches. Use "New model" to add it.`}
              </div>
            ) : (
              <ul className="divide-y divide-border">
                {visibleOptions.map((option) => {
                  const checked = Boolean(option.model && selectedIds.has(option.model.id))
                  const detail = [option.model?.model_code, ...(option.model?.aliases || [])].filter(Boolean).join(" · ")
                  return (
                    <li key={option.key}>
                      <label
                        className={`flex items-center gap-3 px-3 py-2 cursor-pointer transition-colors ${
                          checked ? "bg-primary/5" : "hover:bg-muted"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => (checked && option.model ? untick(option.model.id) : tick([option]))}
                          disabled={busy}
                          className="w-4 h-4 accent-primary"
                        />
                        <span className="flex-1 min-w-0">
                          <span className="block text-sm font-medium truncate">{option.label}</span>
                          {detail && <span className="block text-xs text-muted-foreground truncate">{detail}</span>}
                        </span>
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  )
}
