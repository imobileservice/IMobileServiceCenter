"use client"

import type React from "react"
import { useState, useEffect, useMemo, useCallback, useRef } from "react"
import { motion } from "framer-motion"
import { X, Plus, Trash2, Upload, Loader2, Sparkles, CheckCircle, ScanBarcode } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { productsService } from "@/lib/supabase/services/products"
import { categoriesService, type Category } from "@/lib/supabase/services/categories"
import { storageService } from "@/lib/supabase/services/storage"
import { notifyUpdate } from "@/hooks/use-realtime-updates"
import { toast } from "sonner"
import {
  MODELS_BY_BRAND,
  BRANDS,
  normalizeBrandName,
  extractBrandFromText,
  isPlaceholderBrand,
} from "@/constants/models"
import { brandsService, type Brand } from "@/lib/supabase/services/brands"
import { phoneModelsService, type PhoneModel, type StockedProduct } from "@/lib/supabase/services/phone-models"
import CompatibleModelsPicker from "@/components/admin/compatible-models-picker"
import { createClient } from "@/lib/supabase/client"
import { getApiUrl } from "@/lib/utils/api"

const EXCLUDED_CATEGORIES = ["accessories", "tempered-glass", "smart-watch"]

// Sentinel value for the last entry of the Brand dropdown. Picking it opens the
// "Add New Brand" dialog instead of setting a brand, which is what replaced the
// old "Other" option that left products named "Other MOTO G30 Display".
const ADD_BRAND_OPTION = "__add_new_brand__"

interface ProductModalProps {
  isOpen: boolean
  onClose: () => void
  editingProductId?: string | null
  onProductSaved?: (product: {
    id?: string
    name: string
    barcode: string
    price: number
    /** Let the label modal offer a sticker per compatible phone model. */
    brand?: string
    model?: string
  }) => void
}

/**
 * Resolve to null instead of hanging.
 *
 * "Loading product details..." is shown until the whole load settles, so a
 * single stalled call (the Supabase client waiting on a token refresh, a
 * request the network never answers) used to leave the form stuck for good.
 * Every await in the load path goes through here, so the worst case is a
 * missing field rather than a dead dialog.
 */
function withTimeout<T>(promise: PromiseLike<T>, ms: number, label: string): Promise<T | null> {
  return Promise.race([
    Promise.resolve(promise),
    new Promise<null>((resolve) =>
      setTimeout(() => {
        console.warn(`[ProductModal] ${label} timed out after ${ms}ms - continuing without it`)
        resolve(null)
      }, ms)
    ),
  ])
}

export default function ProductModal({ isOpen, onClose, editingProductId, onProductSaved }: ProductModalProps) {
  const [loading, setLoading] = useState(false)
  const [fetching, setFetching] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [autoSearching, setAutoSearching] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [autoSearchStatus, setAutoSearchStatus] = useState('')
  const [autoSearchSuccess, setAutoSearchSuccess] = useState(false)
  const [categories, setCategories] = useState<Category[]>([])
  const [dbBrands, setDbBrands] = useState<Brand[]>([])
  // Models discovered at runtime (AI lookup / admin entry), keyed by brand name.
  // Merged on top of the static MODELS_BY_BRAND list.
  const [discoveredModels, setDiscoveredModels] = useState<Record<string, string[]>>({})
  const [showAddBrand, setShowAddBrand] = useState(false)
  const [newBrandName, setNewBrandName] = useState("")
  const [addingBrand, setAddingBrand] = useState(false)
  const [brandStatus, setBrandStatus] = useState("")
  // Phone models this ONE product fits. Saved to product_compatibility, never
  // to the products row - so it can never duplicate the product or its stock.
  const [compatibleModels, setCompatibleModels] = useState<PhoneModel[]>([])
  /**
   * Whether `compatibleModels` is what the product really has. Saving replaces
   * the whole list, so it is only sent once the saved one has been read.
   */
  const [modelsStatus, setModelsStatus] = useState<"ready" | "loading" | "failed">("ready")
  /** The product whose models are wanted, so a late answer for another is ignored. */
  const modelsFor = useRef<string | null>(null)
  /**
   * The product whose stock this one shares: "Narzo 20 Display" is the same
   * part as "Oppo A17K Display", so both show and sell from one count.
   */
  const [stockSource, setStockSource] = useState<StockedProduct | null>(null)
  /** Products fitting the ticked phones, offered as stock to share. */
  const [stockOptions, setStockOptions] = useState<StockedProduct[]>([])
  /** The link the product had when the form opened. */
  const savedStockSourceId = useRef<string | null>(null)
  /** Set once the admin picks an option, so a suggestion never overrides it. */
  const stockSourceTouched = useRef(false)
  const [formData, setFormData] = useState({
    name: "",
    category: "",
    sku: "",
    barcode: "",
    brand: "",
    price: "",
    cost_price: "",
    buy_price: "",
    sell_price: "",
    discount_price: "",
    stock: "",
    qty_label: "",
    qty_meegoda: "0",
    qty_padukka: "0",
    qty_padukka_new: "0",
    image: "",
    images: [] as string[],
    description: "",
    condition: "new" as "new" | "used",
    specs: {} as Record<string, string>,
    is_featured: false,
    variants: {
      base_price: 0,
      storage: [] as Array<{ value: string; price_adjustment: number; stock?: number }>,
      ram: [] as Array<{ value: string; price_adjustment: number; stock?: number }>,
      color: [] as Array<{ value: string; hex?: string; image?: string; stock?: number }>,
    },
  })
  /** The form as it is now, for answers that arrive after the admin typed more. */
  const latestForm = useRef(formData)
  latestForm.current = formData

  const loadSavedModels = (productId: string) => {
    modelsFor.current = productId
    setModelsStatus("loading")
    phoneModelsService.getForProduct(productId).then((models) => {
      if (modelsFor.current !== productId) return
      if (models) setCompatibleModels(models)
      setModelsStatus(models ? "ready" : "failed")
    })
  }

  // Determine if the current category should use the Brand -> Model selection flow
  const isModelRequired = useMemo(() => {
    return !!(formData.category && !EXCLUDED_CATEGORIES.includes(formData.category))
  }, [formData.category])

  // Every brand the dropdown offers: the built-in catalogue plus anything an
  // admin has added through the "Add New Brand" dialog, de-duplicated
  // case-insensitively so "wiko" never sits next to "Wiko".
  const allBrands = useMemo(() => {
    const byLower = new Map<string, string>()
    for (const brand of BRANDS) {
      if (isPlaceholderBrand(brand)) continue
      byLower.set(brand.toLowerCase(), brand)
    }
    for (const brand of dbBrands) {
      const name = (brand.name || "").trim()
      if (!name || isPlaceholderBrand(name)) continue
      if (!byLower.has(name.toLowerCase())) byLower.set(name.toLowerCase(), name)
    }
    return Array.from(byLower.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" })
    )
  }, [dbBrands])

  // Get available models for the selected brand: static list first, then
  // whatever was found for a brand added at runtime.
  const availableModels = useMemo(() => {
    if (!formData.brand) return []

    const staticModels = MODELS_BY_BRAND[formData.brand] || []
    const fromDb = dbBrands.find(
      (b) => b.name.toLowerCase() === formData.brand.toLowerCase()
    )?.models
    const extra = [
      ...(Array.isArray(fromDb) ? fromDb : []),
      ...(discoveredModels[formData.brand] || []),
    ]

    const seen = new Set(staticModels.map((m) => m.toLowerCase()))
    const merged = [...staticModels]
    for (const model of extra) {
      const key = (model || "").trim().toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      merged.push(model.trim())
    }
    return merged
  }, [formData.brand, dbBrands, discoveredModels])

  /**
   * Fold models added through the compatibility picker into this brand's list.
   *
   * A phone typed into "Compatible Phone Models" is a real phone, so it belongs
   * in the "Model" dropdown too. The server already writes it to brands.models;
   * merging it here as well means the dropdown offers it in this same session
   * rather than only after the modal is reopened.
   */
  const mergeDiscoveredModels = useCallback((brand: string, names: string[]) => {
    const brandKey = (brand || "").trim()
    if (!brandKey || names.length === 0) return

    setDiscoveredModels((prev) => {
      const current = prev[brandKey] || []
      const seen = new Set(current.map((m) => m.trim().toLowerCase()))
      const additions: string[] = []

      for (const raw of names) {
        const name = String(raw || "").trim()
        const key = name.toLowerCase()
        if (!name || seen.has(key)) continue
        seen.add(key)
        additions.push(name)
      }

      if (additions.length === 0) return prev
      return { ...prev, [brandKey]: [...current, ...additions] }
    })
  }, [])

  // Fetch categories when modal opens
  useEffect(() => {
    if (isOpen) {
      const loadCategories = async () => {
        try {
          const data = await categoriesService.getAll()
          setCategories(data)
        } catch (error) {
          console.error('Failed to load categories:', error)
        }
      }
      loadCategories()

      // Custom brands live in the DB; failure is non-fatal because the static
      // catalogue already covers every brand currently in stock.
      const loadBrands = async () => {
        try {
          setDbBrands(await brandsService.getAll())
        } catch (error) {
          console.error('Failed to load brands:', error)
        }
      }
      loadBrands()
    }
  }, [isOpen])

  // Get category-specific fields from database
  const categoryFields = useMemo(() => {
    if (!formData.category) return null
    const category = categories.find((c) => c.slug === formData.category)
    if (!category || !category.field_config) return null

    // Filter out brand and model since they are now handled globally in the modal
    const fields = (category.field_config.fields || []).filter(
      (field) => field.key !== "brand" && field.key !== "model"
    )

    if (fields.length === 0) return null

    return {
      label: `${category.name} Details`,
      fields: fields,
    }
  }, [formData.category, categories])

  const IS_PHONE_CATEGORY = formData.category === "brand-new-phone" || formData.category === "used-mobile-phone"

  useEffect(() => {
    // Reset loading state when modal opens/closes
    if (!isOpen) {
      setLoading(false)
      setFetching(false)
      return
    }

    // Reset loading state when opening modal
    setLoading(false)
    setFetching(false)

    // Another product opened (or the dialog closed) while this one was loading.
    let cancelled = false
    modelsFor.current = null

    if (editingProductId) {
      const fetchProduct = async () => {
        try {
          setFetching(true)
          setCompatibleModels([])
          setModelsStatus("loading")

          const product = await withTimeout(
            productsService.getById(editingProductId),
            12000,
            'product load'
          )
          if (cancelled) return

          if (!product) {
            // Nothing came back in time - show the form rather than a dialog
            // that never opens, and say why.
            toast.error('Could not load this product. Close and try again.')
            return
          }

          {
            // Parse specs if it's a string
            let specs = {}
            if (product.specs) {
              if (typeof product.specs === 'string') {
                try {
                  specs = JSON.parse(product.specs)
                } catch {
                  specs = {}
                }
              } else {
                specs = product.specs as Record<string, string>
              }
            }

            // Parse variants if it exists
            let variants = {
              base_price: product.price || 0,
              storage: [] as Array<{ value: string; price_adjustment: number; stock?: number }>,
              ram: [] as Array<{ value: string; price_adjustment: number; stock?: number }>,
              color: [] as Array<{ value: string; hex?: string; image?: string; stock?: number }>,
            }

            if ((product as any).variants) {
              try {
                const parsedVariants = typeof (product as any).variants === 'string'
                  ? JSON.parse((product as any).variants)
                  : (product as any).variants

                if (parsedVariants && typeof parsedVariants === 'object' && !Array.isArray(parsedVariants)) {
                  variants = {
                    base_price: parsedVariants.base_price || product.price || 0,
                    storage: Array.isArray(parsedVariants.storage) ? parsedVariants.storage : [],
                    ram: Array.isArray(parsedVariants.ram) ? parsedVariants.ram : [],
                    color: Array.isArray(parsedVariants.color) ? parsedVariants.color : [],
                  }
                }
              } catch (error) {
                console.error('Failed to parse variants:', error)
                // Use default empty variants
              }
            }

            const parsedSpecs = specs as Record<string, string>

            // Safety net for products still carrying the legacy "Other" brand:
            // recover the real manufacturer from the model text ("MOTO G30" ->
            // brand Motorola, model G30) so re-saving cleans the record up.
            let resolvedBrand = product.brand || ""
            let resolvedName = product.name || ""
            if (isPlaceholderBrand(resolvedBrand) && parsedSpecs.model) {
              const extracted = extractBrandFromText(parsedSpecs.model)
              if (extracted) {
                resolvedBrand = extracted.brand
                parsedSpecs.model = extracted.model
                resolvedName = resolvedName.replace(/^other\s+/i, `${extracted.brand} `).trim()
              }
            }

            // Detect custom model: if specs.model exists but isn't in the predefined list,
            // restore the "Custom" + custom_model state so the input field appears
            if (parsedSpecs.model && resolvedBrand) {
              const brandModels = MODELS_BY_BRAND[resolvedBrand] || []
              if (!brandModels.includes(parsedSpecs.model)) {
                parsedSpecs.custom_model = parsedSpecs.model
                parsedSpecs.model = "Custom"
              }
            }

            // Fetch shop-specific stock quantities BEFORE setting form data
            let shopQtyMeegoda = "0"
            let shopQtyPadukka = "0"
            let shopQtyPadukkaNew = "0"
            try {
              const supabase = createClient()
              const stockResult = await withTimeout<{ data: any }>(
                supabase.from('inv_stock').select('*').eq('product_id', editingProductId).single(),
                6000,
                'shop stock'
              )
              const stockData = stockResult?.data
              if (stockData) {
                shopQtyMeegoda = stockData.qty_meegoda?.toString() || "0"
                shopQtyPadukka = stockData.qty_padukka?.toString() || "0"
                shopQtyPadukkaNew = stockData.qty_padukka_new?.toString() || "0"
              }
            } catch (err) {
              console.error('Failed to fetch shop stock:', err)
            }

            // The product this one shares stock with. Both stock rows always hold
            // the same counts, so this product's own quantities describe it.
            let sharedWith: StockedProduct | null = null
            try {
              const supabase = createClient()
              const linkResult = await withTimeout<{ data: any }>(
                supabase.from('products').select('*').eq('id', editingProductId).single(),
                6000,
                'shared stock'
              )
              const sourceId = linkResult?.data?.stock_source_id
              if (sourceId) {
                const { data: source } = await supabase
                  .from('products')
                  .select('id, name, category_id')
                  .eq('id', sourceId)
                  .single()
                if (source) {
                  const qty = [shopQtyMeegoda, shopQtyPadukka, shopQtyPadukkaNew].map((q) => Number(q) || 0)
                  sharedWith = {
                    id: source.id,
                    name: source.name,
                    category_id: source.category_id,
                    stock: qty[0] + qty[1] + qty[2],
                    qty_meegoda: qty[0],
                    qty_padukka: qty[1],
                    qty_padukka_new: qty[2],
                  }
                }
              }
            } catch (err) {
              console.error('Failed to fetch shared stock link:', err)
            }
            if (cancelled) return
            savedStockSourceId.current = sharedWith?.id ?? null
            stockSourceTouched.current = false
            setStockSource(sharedWith)

            setFormData({
              name: resolvedName,
              category: product.category || "",
              sku: (product as any).sku || "",
              barcode: (product as any).barcode || "",
              brand: resolvedBrand,
              price: product.price?.toString() || "",
              cost_price: (product as any).cost_price?.toString() || "",
              buy_price: (product as any).buy_price?.toString() || "",
              sell_price: (product as any).sell_price?.toString() || product.price?.toString() || "",
              discount_price: (product as any).discount_price?.toString() || "",
              stock: product.stock?.toString() || "0",
              qty_label: (product as any).qty_label || "",
              image: product.image || product.images?.[0] || "",
              images: product.images || [],
              description: product.description || "",
              condition: (product.condition as "new" | "used") || "new",
              specs: parsedSpecs,
              is_featured: Boolean((product as any).is_featured),
              variants: variants,
              qty_meegoda: shopQtyMeegoda,
              qty_padukka: shopQtyPadukka,
              qty_padukka_new: shopQtyPadukkaNew,
            })
            // Initialize search query with product name
            setSearchQuery(product.name || "")

            // Existing compatible models so the admin can add/remove later.
            // Deliberately NOT awaited: the form is usable without it, so a
            // slow compatibility call must never hold the whole dialog shut.
            loadSavedModels(editingProductId)

            // Shop stock quantities are now fetched above before setFormData
          }
        } catch (error) {
          if (cancelled) return
          console.error('Failed to fetch product:', error)
          toast.error('Failed to load product details')
        } finally {
          if (!cancelled) setFetching(false)
        }
      }
      fetchProduct()
    } else {
      // Reset form for new product
      setCompatibleModels([])
      setModelsStatus("ready")
      setStockSource(null)
      setStockOptions([])
      savedStockSourceId.current = null
      stockSourceTouched.current = false
      setFormData({
        name: "",
        category: "",
        sku: "",
        barcode: "",
        brand: "",
        price: "",
        cost_price: "",
        buy_price: "",
        sell_price: "",
        discount_price: "",
        stock: "",
        qty_label: "",
        qty_meegoda: "0",
        qty_padukka: "0",
        qty_padukka_new: "0",
        image: "",
        images: [],
        description: "",
        condition: "new",
        specs: {},
        is_featured: false,
        variants: {
          base_price: 0,
          storage: [],
          ram: [],
          color: [],
        },
      })
      setSearchQuery("")
    }

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingProductId, isOpen])

  // Products of the same category that fit the ticked phones are offered as
  // stock to share. A new product with no stock typed in takes the best-stocked
  // one straight away; an edit never links on its own.
  useEffect(() => {
    if (!isOpen) return
    let active = true
    const categoryId = categories.find((c) => c.slug === formData.category)?.id

    // A phone's battery, ribbon, PCB and display all fit it but are not the same
    // part, so a choice made under another category does not carry over.
    const strayChoice = Boolean(
      stockSource && stockSource.id !== savedStockSourceId.current && stockSource.category_id !== categoryId
    )
    if (strayChoice) {
      stockSourceTouched.current = false
      setStockSource(null)
    }

    if (!categoryId) {
      setStockOptions([])
      return
    }

    const rank = { linked: 0, name: 1, part_of_name: 2 }
    phoneModelsService.getProductsForModels(compatibleModels.map((m) => m.id)).then((products) => {
      if (!active) return
      const options = products
        .filter((p) => p.id !== editingProductId && p.category_id === categoryId)
        .sort((a, b) => rank[a.match || "linked"] - rank[b.match || "linked"] || b.stock - a.stock)
      setStockOptions(options)

      if (!editingProductId && !stockSourceTouched.current) {
        const form = latestForm.current
        const ownStockTyped = [form.qty_meegoda, form.qty_padukka, form.qty_padukka_new]
          .some((q) => Number(q) > 0)
        // A product that only lists this phone among others is offered, never assumed.
        const best = options[0]?.match === "part_of_name" ? undefined : options[0]
        setStockSource(!ownStockTyped && best && best.stock > 0 ? best : null)
      }
    })

    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, compatibleModels, formData.category, categories, editingProductId])

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const { name, value } = e.target

    // Each category has its own models, so a new product starts over with the
    // ticks. An existing product keeps what it was saved with.
    if (name === "category" && !editingProductId) setCompatibleModels([])

    setFormData((prev) => {
      const newData = { ...prev, [name]: value }

      // Clear specs when category changes
      if (name === "category") {
        newData.specs = {}
        // Enforce "New" condition for repair parts categories (those requiring models)
        if (!EXCLUDED_CATEGORIES.includes(value) && value !== "used-mobile-phone") {
          newData.condition = "new"
        }
      }

      // Auto-generate Name for model-required categories
      if ((name === "brand" || name === "category" || name === "specs") && !EXCLUDED_CATEGORIES.includes(newData.category)) {
        const brand = newData.brand || ""
        const rawModel = newData.specs.model || ""
        const model = rawModel === "Custom" ? (newData.specs.custom_model || "") : rawModel
        const categoryObj = categories.find((c) => c.slug === newData.category)
        const categoryName = categoryObj ? categoryObj.name.replace(/\(main\)/i, "").trim() : ""

        if (brand || model) {
          newData.name = `${brand} ${model} ${categoryName}`.trim()
        }
      }

      return newData
    })
  }

  /**
   * The Brand dropdown's last entry opens the "Add New Brand" dialog rather
   * than selecting a value, so it needs its own handler.
   */
  const handleBrandSelectChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    if (e.target.value === ADD_BRAND_OPTION) {
      setNewBrandName("")
      setBrandStatus("")
      setShowAddBrand(true)
      return
    }
    handleChange(e)
  }

  /**
   * Save a brand typed into the dialog, then look up its models so the Model
   * dropdown is populated straight away. When the lookup finds nothing the
   * admin still has the existing "Other / Custom Model" free-text route.
   */
  const handleAddBrand = async () => {
    const canonical = normalizeBrandName(newBrandName)

    if (canonical.length < 2) {
      toast.error("Please enter a brand name")
      return
    }
    if (isPlaceholderBrand(canonical)) {
      toast.error('Please enter the real manufacturer name, not "Other"')
      return
    }

    const alreadyListed = allBrands.find((b) => b.toLowerCase() === canonical.toLowerCase())

    setAddingBrand(true)
    try {
      let savedName = alreadyListed || canonical

      if (!alreadyListed) {
        setBrandStatus(`Adding "${canonical}"...`)
        try {
          const brand = await brandsService.create(canonical)
          savedName = brand.name
          setDbBrands((prev) =>
            prev.some((b) => b.name.toLowerCase() === brand.name.toLowerCase())
              ? prev
              : [...prev, brand]
          )
        } catch (error: any) {
          // The brand still gets used for this product even if it could not be
          // stored - better a correctly branded product than a blocked save.
          console.error('Failed to save brand:', error)
          toast.warning(`Using "${canonical}" for this product, but it could not be saved to the brand list.`)
        }
      }

      // Select the brand and clear any model chosen for the previous one
      setFormData((prev) => {
        const specs = { ...prev.specs, model: "", custom_model: "" }
        const categoryObj = categories.find((c) => c.slug === prev.category)
        const categoryName = categoryObj ? categoryObj.name.replace(/\(main\)/i, "").trim() : ""
        return {
          ...prev,
          brand: savedName,
          specs,
          name: `${savedName} ${categoryName}`.trim().replace(/\s+/g, " "),
        }
      })

      setBrandStatus(`Searching models for "${savedName}"...`)
      const models = await brandsService.getModels(savedName)

      if (models.length > 0) {
        setDiscoveredModels((prev) => ({ ...prev, [savedName]: models }))
        toast.success(`${savedName} added - found ${models.length} models`)
      } else {
        // Nothing found online - drop straight into the custom-model input so
        // the admin can just type the model, exactly as before.
        setFormData((prev) => ({ ...prev, specs: { ...prev.specs, model: "Custom" } }))
        toast.success(`${savedName} added. No model list found, type the model name instead.`)
      }

      setShowAddBrand(false)
      setNewBrandName("")
    } finally {
      setAddingBrand(false)
      setBrandStatus("")
    }
  }

  const handleSpecChange = (key: string, value: string) => {
    setFormData((prev) => {
      const newData = {
        ...prev,
        specs: {
          ...prev.specs,
          [key]: value,
        },
      }

      // Re-generate Name if model changes
      if (!EXCLUDED_CATEGORIES.includes(newData.category)) {
        const brand = newData.brand || ""
        const rawModel = newData.specs.model || ""
        const model = rawModel === "Custom" ? (newData.specs.custom_model || "") : rawModel
        const categoryObj = categories.find((c) => c.slug === newData.category)
        const categoryName = categoryObj ? categoryObj.name.replace(/\(main\)/i, "").trim() : ""

        if (brand || model) {
          newData.name = `${brand} ${model} ${categoryName}`.trim().replace(/\s+/g, " ")
        }
      }

      return newData
    })
  }

  const handleImageAdd = () => {
    if (formData.image.trim()) {
      setFormData((prev) => ({
        ...prev,
        images: [...prev.images, prev.image],
        image: "",
      }))
    }
  }

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0) return

    setUploading(true)
    const errors: string[] = []
    const successfulUploads: string[] = []

    try {
      // Process files sequentially to avoid overwhelming the storage
      for (const file of Array.from(files)) {
        try {
          // Validate file type
          if (!file.type.startsWith('image/')) {
            errors.push(`${file.name} is not an image file`)
            continue
          }

          // Validate file size (max 5MB)
          if (file.size > 5 * 1024 * 1024) {
            errors.push(`${file.name} is too large. Maximum size is 5MB`)
            continue
          }

          // Upload to Supabase Storage
          const url = await storageService.uploadProductImage(file, editingProductId || undefined)
          successfulUploads.push(url)
        } catch (error: any) {
          errors.push(`${file.name}: ${error.message || 'Upload failed'}`)
        }
      }

      if (successfulUploads.length > 0) {
        setFormData((prev) => ({
          ...prev,
          images: [...prev.images, ...successfulUploads],
        }))
        toast.success(`Successfully uploaded ${successfulUploads.length} image(s)`)
      }

      if (errors.length > 0) {
        // Show first error in detail if it's a bucket error
        const firstError = errors[0]
        if (firstError.includes('Bucket not found')) {
          toast.error(
            'Storage bucket not configured. Please create the "product-images" bucket in Supabase Storage. Check the console for details.',
            { duration: 10000 }
          )
          console.error('📦 Storage Setup Required:\n', firstError)
        } else {
          toast.error(`Failed to upload ${errors.length} image(s): ${errors.slice(0, 2).join(', ')}${errors.length > 2 ? '...' : ''}`)
        }
      }
    } catch (error: any) {
      console.error('Failed to upload images:', error)
      if (error.message?.includes('Bucket not found')) {
        toast.error(
          'Storage bucket not configured. Please create the "product-images" bucket in Supabase Storage.',
          { duration: 10000 }
        )
        console.error('📦 Storage Setup Required:\n', error.message)
      } else {
        toast.error(error.message || 'Failed to upload images')
      }
    } finally {
      setUploading(false)
      // Reset file input
      e.target.value = ''
    }
  }

  const handleImageRemove = (index: number) => {
    setFormData((prev) => ({
      ...prev,
      images: prev.images.filter((_, i) => i !== index),
    }))
  }

  // Auto Search & Fill - searches the internet for product data
  const handleAutoSearchAndFill = async () => {
    if (!searchQuery || searchQuery.trim().length < 2) {
      toast.error('Please enter a product model name first')
      return
    }

    setAutoSearching(true)
    setAutoSearchSuccess(false)
    setAutoSearchStatus('Searching Global Database & AI...')

    try {
      setAutoSearchStatus('Fetching specifications & AI insights...')

      // Must go through getApiUrl: the API lives on the Railway backend, not on
      // the Pages origin that serves this app. A relative /api/* URL hits Pages,
      // which has no such route, so the response is HTML and .json() blows up.
      const response = await fetch(getApiUrl('/api/admin/product-search'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ modelName: searchQuery.trim() }),
      })

      if (!response.ok) {
        const err = await response.json().catch(() => ({ error: `Search failed (Status: ${response.status})` }))
        throw new Error(err.message || err.error || `Search failed (Status: ${response.status})`)
      }

      const { data } = await response.json()

      setAutoSearchStatus('Filling in product details...')

      // Auto-fill ALL form fields
      setFormData(prev => {
        const newImages = data.images || []
        const primaryImage = newImages.length > 0 ? newImages[0] : prev.image

        return {
          ...prev,
          name: data.name || prev.name,
          brand: data.brand || prev.brand,
          category: data.category || prev.category || "mobile-phones",
          description: data.description || prev.description,
          // Fill sell price from auto-search data
          sell_price: data.price ? String(data.price) : prev.sell_price,
          price: data.price ? String(data.price) : prev.price,
          // Fill images - if new images found, use them as primary and in the list
          images: newImages.length > 0 ? newImages : prev.images,
          image: '', // Clear the URL input field
          // Fill specs
          specs: data.specs && Object.keys(data.specs).some((k: string) => data.specs[k])
            ? Object.fromEntries(Object.entries(data.specs).filter(([, v]) => v && String(v).trim()).map(([k, v]) => [k, String(v)])) as Record<string, string>
            : prev.specs,
          // Fill variants
          variants: {
            base_price: data.price || Number.parseFloat(prev.price) || 0,
            storage: data.variants?.storage && data.variants.storage.length > 0 ? data.variants.storage : prev.variants.storage,
            ram: data.variants?.ram && data.variants.ram.length > 0 ? data.variants.ram : prev.variants.ram,
            color: data.variants?.color && data.variants.color.length > 0 ? data.variants.color : prev.variants.color,
          },
        }
      })

      setAutoSearchSuccess(true)
      const source = data.source === 'gsmarena' || data.source?.includes('gsmarena') ? 'GSMArena' : 'product database'
      const imageCount = data.images?.length || 0
      toast.success(
        `✅ Auto-filled from ${source}! Found ${data.variants?.storage?.length || 0} storage options, ${data.variants?.color?.length || 0} colors${imageCount > 0 ? `, ${imageCount} images` : ''}.`,
        { duration: 5000 }
      )

      // Reset success indicator after 3 seconds
      setTimeout(() => setAutoSearchSuccess(false), 3000)
    } catch (error: any) {
      console.error('[AutoSearch] Error:', error)
      toast.error(error.message || 'Could not find product data. Please fill in manually.')
    } finally {
      setAutoSearching(false)
      setAutoSearchStatus('')
    }
  }

  // Variant management functions
  const handleAutoFillVariants = async () => {
    // Now delegates to the full auto-search
    await handleAutoSearchAndFill()
  }

  const addStorageOption = () => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        storage: [...prev.variants.storage, { value: '', price_adjustment: 0, stock: 0 }],
      },
    }))
  }

  const updateStorageOption = (index: number, field: 'value' | 'price_adjustment' | 'stock', value: string | number) => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        storage: prev.variants.storage.map((item, i) =>
          i === index ? { ...item, [field]: value } : item
        ),
      },
    }))
  }

  const removeStorageOption = (index: number) => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        storage: prev.variants.storage.filter((_, i) => i !== index),
      },
    }))
  }

  const addRAMOption = () => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        ram: [...prev.variants.ram, { value: '', price_adjustment: 0, stock: 0 }],
      },
    }))
  }

  const updateRAMOption = (index: number, field: 'value' | 'price_adjustment' | 'stock', value: string | number) => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        ram: prev.variants.ram.map((item, i) =>
          i === index ? { ...item, [field]: value } : item
        ),
      },
    }))
  }

  const removeRAMOption = (index: number) => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        ram: prev.variants.ram.filter((_, i) => i !== index),
      },
    }))
  }

  const addColorOption = () => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        color: [...prev.variants.color, { value: '', hex: '#000000', stock: 0 }],
      },
    }))
  }

  const updateColorOption = (index: number, field: 'value' | 'hex' | 'image' | 'stock', value: string | number) => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        color: prev.variants.color.map((item, i) =>
          i === index ? { ...item, [field]: value } : item
        ),
      },
    }))
  }

  const removeColorOption = (index: number) => {
    setFormData((prev) => ({
      ...prev,
      variants: {
        ...prev.variants,
        color: prev.variants.color.filter((_, i) => i !== index),
      },
    }))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    // Prevent double submission
    if (loading) {
      return
    }

    setLoading(true)

    try {
      // A real brand is mandatory for model-based categories. This is what stops
      // new products from ending up named "Other <model> Display" again.
      if (isModelRequired && isPlaceholderBrand(formData.brand)) {
        toast.error('Please select a real brand. Use "+ Add New Brand..." if it is not listed.')
        setLoading(false)
        return
      }

      // Validate category-specific required fields
      const isApple = String(formData.brand || '').trim().toLowerCase() === 'apple'
      if (categoryFields) {
        const missingFields: string[] = []
        categoryFields.fields.forEach((field) => {
          // For Apple products, RAM is optional (only storage is required)
          if (field.key === 'ram' && isApple) {
            return
          }
          if (field.required && !formData.specs[field.key]) {
            missingFields.push(field.label)
          }
        })
        if (missingFields.length > 0) {
          toast.error(`Please fill in required fields: ${missingFields.join(', ')}`)
          setLoading(false)
          return
        }
      }

      const basePrice = Number.parseFloat(formData.price) || 0

      // Resolve custom model name before saving
      const specsToSave = { ...formData.specs }
      if (specsToSave.model === "Custom" && specsToSave.custom_model) {
        specsToSave.model = specsToSave.custom_model
      }
      delete specsToSave.custom_model

      const costPrice = Number.parseFloat(formData.cost_price) || null
      const buyPrice = Number.parseFloat(formData.buy_price) || 0
      const sellPrice = Number.parseFloat(formData.sell_price) || basePrice
      const discountPrice = Number.parseFloat(formData.discount_price) || null

      // Calculate total stock as sum of all shop quantities
      const qtyMeegoda = Number.parseInt(formData.qty_meegoda) || 0
      const qtyPadukka = Number.parseInt(formData.qty_padukka) || 0
      const qtyPadukkaNew = Number.parseInt(formData.qty_padukka_new) || 0
      const totalStock = qtyMeegoda + qtyPadukka + qtyPadukkaNew

      // stock_source_id is only sent when it changes, so a database without the
      // shared-stock migration keeps saving ordinary products.
      const stockSourceId = stockSource?.id ?? null
      const stockSourceChanged = stockSourceId !== savedStockSourceId.current
      // A new link takes the other product's stock as it is; the form's own
      // quantities are left out so they cannot overwrite the shared count.
      const takesSharedStock = Boolean(stockSource) && stockSourceChanged

      const productData: any = {
        name: formData.name,
        category: formData.category,
        sku: formData.sku.trim() || null,
        brand: formData.brand || null,
        price: sellPrice, // Sell price is the main price shown to customers
        cost_price: costPrice,
        buy_price: buyPrice || null,
        sell_price: sellPrice,
        discount_price: discountPrice,
        stock: totalStock,
        qty_label: formData.qty_label.trim() || null,
        qty_meegoda: qtyMeegoda,
        qty_padukka: qtyPadukka,
        qty_padukka_new: qtyPadukkaNew,
        description: formData.description || null,
        condition: formData.condition,
        specs: Object.keys(specsToSave).length > 0 ? specsToSave : null,
        is_featured: formData.is_featured,
      }

      // Relationship rows, saved by the API into product_compatibility. One
      // product, many models - stock stays a single value. Left out when the
      // saved list could not be read, which keeps the existing links.
      if (modelsStatus === "ready") {
        productData.compatible_model_ids = compatibleModels.map((m) => m.id)
      }

      if (stockSourceChanged) productData.stock_source_id = stockSourceId
      if (takesSharedStock) {
        delete productData.stock
        delete productData.qty_meegoda
        delete productData.qty_padukka
        delete productData.qty_padukka_new
      }

      // Keep scanned codes as text so leading zeros survive. Existing products
      // retain their barcode; leaving this blank on creation asks the API to generate one.
      if (!editingProductId && formData.barcode.trim()) {
        productData.barcode = formData.barcode.trim()
      }

      // Set primary image
      if (formData.images.length > 0) {
        productData.image = formData.images[0]
        productData.images = formData.images
      } else if (formData.image) {
        productData.image = formData.image
        productData.images = [formData.image]
      }

      // Add variants if configured
      const hasVariants = (formData.variants?.storage?.length || 0) > 0 ||
        (formData.variants?.ram?.length || 0) > 0 ||
        (formData.variants?.color?.length || 0) > 0

      if (hasVariants) {
        productData.variants = {
          base_price: basePrice,
          storage: (formData.variants?.storage || []).filter(s => s.value.trim() !== ''),
          ram: (formData.variants?.ram || []).filter(r => r.value.trim() !== ''),
          color: (formData.variants?.color || []).filter(c => c.value.trim() !== ''),
        }
      }

      if (editingProductId) {
        await productsService.update(editingProductId, productData)
        // Directly upsert inv_stock from frontend to ensure shop quantities are saved
        if (!takesSharedStock) {
          try {
            const supabase = createClient()
            await supabase.from('inv_stock').upsert({
              product_id: editingProductId,
              qty_meegoda: qtyMeegoda,
              qty_padukka: qtyPadukka,
              qty_padukka_new: qtyPadukkaNew,
              quantity: totalStock,
              low_stock_threshold: 5,
            }, { onConflict: 'product_id' })
            // Also sync products.stock column directly
            await supabase.from('products').update({ stock: totalStock }).eq('id', editingProductId)
          } catch (stockErr) {
            console.error('Failed to sync inv_stock from frontend:', stockErr)
          }
        }
        toast.success('Product updated successfully')
        onClose()
      } else {
        const created = await productsService.create(productData)
        // Directly upsert inv_stock from frontend to ensure shop quantities are saved
        const createdId = (created as any)?.id || (created as any)?.data?.id
        if (createdId && !takesSharedStock) {
          try {
            const supabase = createClient()
            await supabase.from('inv_stock').upsert({
              product_id: createdId,
              qty_meegoda: qtyMeegoda,
              qty_padukka: qtyPadukka,
              qty_padukka_new: qtyPadukkaNew,
              quantity: totalStock,
              low_stock_threshold: 5,
            }, { onConflict: 'product_id' })
            // Also sync products.stock column directly
            await supabase.from('products').update({ stock: totalStock }).eq('id', createdId)
          } catch (stockErr) {
            console.error('Failed to sync inv_stock from frontend:', stockErr)
          }
        }
        toast.success('Product created! Opening barcode label...')
        onClose()
        // Notify parent with created product so barcode modal auto-opens
        if (onProductSaved && created) {
          const barcode = (created as any).barcode || (created as any).data?.barcode
          const price = buyPrice || ((created as any).price ?? (created as any).data?.price ?? basePrice)
          const name = (created as any).name ?? (created as any).data?.name ?? formData.name
          if (barcode) {
            setTimeout(() => onProductSaved({
              id: createdId,
              name,
              barcode,
              price,
              brand: formData.brand || undefined,
              model: specsToSave.model || undefined,
            }), 200)
          }
        }
      }
      // Notify all pages about the product update (real-time refresh)
      setTimeout(() => {
        notifyUpdate('product')
      }, 300)
    } catch (error: any) {
      console.error('Failed to save product:', error)
      toast.error(error.message || 'Failed to save product')
    } finally {
      setLoading(false)
    }
  }

  // The phone a new product is for, so the first product of a category has a
  // model to tick. Display names carry grades ("A05 W/F"), which are not phones.
  const newProductModel = /display/i.test(formData.category)
    ? undefined
    : formData.specs.model === "Custom"
      ? formData.specs.custom_model
      : formData.specs.model

  // A link made in this session shows the other product's stock read-only; an
  // existing link edits the shared count like any other product's stock.
  const stockLocked = Boolean(stockSource) && (stockSource?.id ?? null) !== savedStockSourceId.current
  const shareOptions =
    stockSource && !stockOptions.some((option) => option.id === stockSource.id)
      ? [stockSource, ...stockOptions]
      : stockOptions

  if (!isOpen) return null

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4"
    >
      <motion.div
        initial={{ scale: 0.95, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.95, opacity: 0 }}
        className="bg-card border border-border rounded-lg p-6 max-w-4xl w-full max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-2xl font-bold">{editingProductId ? "Edit Product" : "Add Product"}</h2>
          <button
            onClick={onClose}
            className="p-1 hover:bg-muted rounded-lg"
            aria-label="Close modal"
            title="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {fetching ? (
          <div className="text-center py-8">Loading product details...</div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-6">
            {/* Auto Search & Fill Banner */}
            <div className="rounded-xl border border-border bg-gradient-to-r from-blue-500/10 via-purple-500/10 to-pink-500/10 p-4">
              <div className="flex items-start gap-3">
                <div className="flex-1">
                  <p className="text-sm font-semibold text-foreground mb-1">🔍 Auto Search & Fill</p>
                  <p className="text-xs text-muted-foreground">Type the product model name below and click the button to automatically fill all fields from the internet.</p>
                </div>
              </div>
              <div className="flex gap-2 mt-3">
                <Input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="e.g. iPhone 15 Pro Max, Samsung Galaxy S24 Ultra..."
                  className="flex-1"
                  disabled={autoSearching}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleAutoSearchAndFill()
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={handleAutoSearchAndFill}
                  disabled={autoSearching || !searchQuery.trim()}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg font-semibold text-sm transition-all duration-200 whitespace-nowrap ${autoSearchSuccess
                    ? 'bg-green-500 text-white'
                    : autoSearching
                      ? 'bg-blue-500/80 text-white cursor-not-allowed'
                      : 'bg-gradient-to-r from-blue-500 to-purple-600 text-white hover:from-blue-600 hover:to-purple-700 shadow-lg hover:shadow-blue-500/25'
                    } disabled:opacity-60`}
                >
                  {autoSearchSuccess ? (
                    <><CheckCircle className="w-4 h-4" /> Filled!</>
                  ) : autoSearching ? (
                    <><Loader2 className="w-4 h-4 animate-spin" /> {autoSearchStatus || 'Searching...'}</>
                  ) : (
                    <><Sparkles className="w-4 h-4" /> Auto Search & Fill</>
                  )}
                </button>
              </div>
              {autoSearching && (
                <div className="mt-2 flex items-center gap-2 text-xs text-blue-400">
                  <div className="flex gap-1">
                    <span className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
                    <span className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
                    <span className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
                  </div>
                  {autoSearchStatus}
                </div>
              )}
            </div>

            {/* Basic Information */}
            <div className="space-y-4">
              <h3 className="text-lg font-semibold border-b border-border pb-2">Basic Information</h3>

              <div>
                <label htmlFor="product-barcode" className="flex items-center gap-2 text-sm font-semibold mb-2">
                  <ScanBarcode className="w-4 h-4" /> Barcode
                </label>
                <Input
                  id="product-barcode"
                  type="text"
                  name="barcode"
                  value={formData.barcode}
                  onChange={handleChange}
                  placeholder="Scan an existing barcode or type it here"
                  autoFocus={!editingProductId}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={128}
                  readOnly={!!editingProductId}
                  disabled={loading}
                  aria-describedby="product-barcode-help"
                  className={editingProductId ? "bg-muted font-mono" : "font-mono"}
                  onFocus={event => event.currentTarget.select()}
                  onKeyDown={event => {
                    // Keyboard scanners commonly finish with Enter. Capturing a
                    // barcode must not submit an otherwise completed product form.
                    if (event.key === 'Enter') event.preventDefault()
                  }}
                />
                <p id="product-barcode-help" className="text-xs text-muted-foreground mt-1">
                  {editingProductId
                    ? "This product keeps its existing barcode."
                    : "Click this field and scan with your USB or Bluetooth scanner. Leave blank to generate a barcode automatically, then complete the product details and click Add Product."}
                </p>
              </div>

              <div>
                <label className="block text-sm font-semibold mb-2">Product Name *</label>
                <Input
                  type="text"
                  name="name"
                  value={formData.name}
                  onChange={handleChange}
                  placeholder="iPhone 15 Pro Max"
                  required
                  readOnly={isModelRequired}
                  className={isModelRequired ? "bg-muted cursor-not-allowed opacity-80" : ""}
                />
                {isModelRequired && (
                  <p className="text-[10px] text-muted-foreground mt-1">
                    Name is automatically generated from Brand, Model, and Category.
                  </p>
                )}
              </div>

              <div>
                <label className="block text-sm font-semibold mb-2">SKU</label>
                <Input
                  type="text"
                  name="sku"
                  value={formData.sku}
                  onChange={handleChange}
                  placeholder="DSP001"
                />
                <p className="text-[10px] text-muted-foreground mt-1">
                  Optional shop code for this one physical item, separate from its barcode.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="category-select" className="block text-sm font-semibold mb-2">Category *</label>
                  <select
                    id="category-select"
                    name="category"
                    value={formData.category}
                    onChange={handleChange}
                    className="w-full px-3 py-2 border border-border rounded-lg bg-background"
                    required
                    aria-label="Select product category"
                  >
                    <option value="">Select category</option>
                    {categories
                      .filter(c => c.is_active)
                      .map((category) => (
                        <option key={category.id} value={category.slug}>
                          {category.name}
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-2">Brand {isModelRequired && "*"}</label>
                  {isModelRequired ? (
                    <select
                      name="brand"
                      value={formData.brand}
                      onChange={handleBrandSelectChange}
                      className="w-full px-3 py-2 border border-border rounded-lg bg-background"
                      required={!!isModelRequired}
                    >
                      <option value="">Select Brand</option>
                      {allBrands.map((brand) => (
                        <option key={brand} value={brand}>
                          {brand}
                        </option>
                      ))}
                      <option value={ADD_BRAND_OPTION}>+ Add New Brand...</option>
                    </select>
                  ) : (
                    <Input
                      type="text"
                      name="brand"
                      value={formData.brand}
                      onChange={handleChange}
                      placeholder="Apple, Samsung, etc."
                    />
                  )}
                </div>
              </div>

              {isModelRequired && (
                <div className="grid grid-cols-1 gap-4">
                  <div>
                    <label className="block text-sm font-semibold mb-2">Model *</label>
                    <div className="flex gap-2">
                      <select
                        name="model"
                        value={formData.specs.model === "Custom" ? "Custom" : (formData.specs.model || "")}
                        onChange={(e) => {
                          const val = e.target.value;
                          handleSpecChange("model", val);
                          // Clear custom_model when switching away from Custom
                          if (val !== "Custom") {
                            handleSpecChange("custom_model", "");
                          }
                        }}
                        className="flex-1 px-3 py-2 border border-border rounded-lg bg-background"
                        required
                        disabled={!formData.brand}
                      >
                        <option value="">{formData.brand ? "Select Model" : "Select Brand First"}</option>
                        {availableModels.map((model) => (
                          <option key={model} value={model}>
                            {model}
                          </option>
                        ))}
                        <option value="Custom">Other / Custom Model</option>
                      </select>

                      {formData.specs.model === "Custom" && (
                        <Input
                          type="text"
                          value={formData.specs.custom_model || ""}
                          placeholder="Type model name..."
                          className="flex-1"
                          required
                          onChange={(e) => handleSpecChange("custom_model", e.target.value)}
                        />
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* One product -> many phone models. Applies to any spare part
                  (display, battery, charging port, camera...), not just displays. */}
              <div className="pt-4 border-t border-border space-y-3">
                {modelsStatus === "loading" && (
                  <p className="text-xs text-muted-foreground">Loading this product's compatible models...</p>
                )}
                {modelsStatus === "failed" && editingProductId && (
                  <p className="text-xs p-3 rounded-lg bg-destructive/10 text-destructive">
                    Could not load this product's compatible models. You can still save the product; its
                    existing models stay as they are.{" "}
                    <button
                      type="button"
                      className="font-semibold underline"
                      onClick={() => loadSavedModels(editingProductId)}
                    >
                      Try again
                    </button>
                  </p>
                )}
                <CompatibleModelsPicker
                  value={compatibleModels}
                  onChange={setCompatibleModels}
                  category={formData.category}
                  categoryName={categories.find((c) => c.slug === formData.category)?.name}
                  brand={formData.brand}
                  ownModel={editingProductId ? undefined : newProductModel}
                  brands={allBrands}
                  brandModelSuggestions={availableModels}
                  onModelsCreated={mergeDiscoveredModels}
                  disabled={loading || modelsStatus !== "ready"}
                />
              </div>

              {/* The same part as a product already on the shelf: one shared count. */}
              {shareOptions.length > 0 && (
                <div className="rounded-lg border border-border p-4 space-y-2">
                  <label htmlFor="stock-source-select" className="block text-sm font-semibold">Stock</label>
                  <select
                    id="stock-source-select"
                    value={stockSource?.id || ""}
                    onChange={(e) => {
                      stockSourceTouched.current = true
                      setStockSource(shareOptions.find((option) => option.id === e.target.value) || null)
                    }}
                    className="w-full px-3 py-2 border border-border rounded-lg bg-background"
                    disabled={loading}
                  >
                    <option value="">Own stock - enter the quantities below</option>
                    {shareOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        Same stock as {option.name} ({option.stock} in stock)
                      </option>
                    ))}
                  </select>
                  {stockSource && (
                    <p className="text-xs text-muted-foreground">
                      This product and {stockSource.name} share one stock count. Selling, returning or
                      restocking either one updates both.
                    </p>
                  )}
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="condition-select" className="block text-sm font-semibold mb-2">Condition *</label>
                  <select
                    id="condition-select"
                    name="condition"
                    value={formData.condition}
                    onChange={handleChange}
                    className={`w-full px-3 py-2 border border-border rounded-lg bg-background ${isModelRequired && formData.category !== 'used-mobile-phone' ? 'opacity-70 cursor-not-allowed' : ''}`}
                    required
                    disabled={isModelRequired && formData.category !== 'used-mobile-phone'}
                    aria-label="Select product condition"
                  >
                    <option value="new">New</option>
                    <option value="used">Used</option>
                  </select>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-sm font-semibold mb-2">Meegoda Stock *</label>
                    <Input
                      type="number"
                      name="qty_meegoda"
                      value={stockLocked ? String(stockSource?.qty_meegoda ?? 0) : formData.qty_meegoda}
                      onChange={handleChange}
                      disabled={stockLocked}
                      placeholder="0"
                      min="0"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-semibold mb-2">Padukka Stock *</label>
                    <Input
                      type="number"
                      name="qty_padukka"
                      value={stockLocked ? String(stockSource?.qty_padukka ?? 0) : formData.qty_padukka}
                      onChange={handleChange}
                      disabled={stockLocked}
                      placeholder="0"
                      min="0"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-semibold mb-2">Padukka New Stock *</label>
                    <Input
                      type="number"
                      name="qty_padukka_new"
                      value={stockLocked ? String(stockSource?.qty_padukka_new ?? 0) : formData.qty_padukka_new}
                      onChange={handleChange}
                      disabled={stockLocked}
                      placeholder="0"
                      min="0"
                      required
                    />
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-sm font-semibold mb-2">Qty Label</label>
                <Input
                  type="text"
                  name="qty_label"
                  value={formData.qty_label}
                  onChange={handleChange}
                  placeholder="e.g. Box of 25, Pair, Set of 4"
                  maxLength={40}
                />
                <p className="text-xs text-muted-foreground mt-1">
                  Optional. Only for items that always come in a fixed unit. Leave empty for normal products.
                </p>
              </div>
            </div>

            {/* Pricing */}
            <div className="space-y-4">
              <h3 className="text-lg font-semibold border-b border-border pb-2">Pricing</h3>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-semibold mb-2">Buy Price</label>
                  <Input
                    type="number"
                    name="cost_price"
                    value={formData.cost_price}
                    onChange={handleChange}
                    placeholder="0"
                    step="0.01"
                    min="0"
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Supplier / purchase cost.
                  </p>
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-2">Inventory Price *</label>
                  <Input
                    type="number"
                    name="buy_price"
                    value={formData.buy_price}
                    onChange={handleChange}
                    placeholder="0"
                    step="0.01"
                    min="0"
                    required
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Internal inventory price.
                  </p>
                </div>
              </div>

              {/* Margin 1: Buy Price → Inventory Price */}
              {formData.cost_price && formData.buy_price && (
                <div className="flex items-center gap-3 px-3 py-2 rounded-lg bg-blue-500/5 border border-blue-500/20 text-sm">
                  <span className="text-muted-foreground whitespace-nowrap">Buy → Inventory:</span>
                  {(() => {
                    const cost = Number.parseFloat(formData.cost_price) || 0
                    const inv = Number.parseFloat(formData.buy_price) || 0
                    const profit = inv - cost
                    const marginPct = cost > 0 ? ((profit / cost) * 100).toFixed(1) : '0.0'
                    const isPositive = profit > 0
                    return (
                      <>
                        <span className={`font-semibold ${isPositive ? 'text-blue-400' : 'text-red-500'}`}>
                          Rs. {profit.toLocaleString()}
                        </span>
                        <span className={`text-xs px-2 py-0.5 rounded-full ${isPositive ? 'bg-blue-500/10 text-blue-400' : 'bg-red-500/10 text-red-500'}`}>
                          {isPositive ? '+' : ''}{marginPct}%
                        </span>
                      </>
                    )
                  })()}
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-semibold mb-2">Website Price *</label>
                  <Input
                    type="number"
                    name="sell_price"
                    value={formData.sell_price}
                    onChange={(e) => {
                      handleChange(e)
                      // Sync sell_price to price (base price) so variant logic still works
                      setFormData(prev => ({ ...prev, price: e.target.value }))
                    }}
                    placeholder="0"
                    step="0.01"
                    min="0"
                    required
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Website show price.
                  </p>
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-2">Discount Price</label>
                  <Input
                    type="number"
                    name="discount_price"
                    value={formData.discount_price}
                    onChange={handleChange}
                    placeholder="Optional"
                    step="0.01"
                    min="0"
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Sale / promotional price.
                  </p>
                </div>
              </div>

              {/* Margin 2: Inventory Price → Website Price */}
              {formData.buy_price && formData.sell_price && (
                <div className="flex items-center gap-3 px-3 py-2 rounded-lg bg-green-500/5 border border-green-500/20 text-sm">
                  <span className="text-muted-foreground whitespace-nowrap">Inventory → Website:</span>
                  {(() => {
                    const inv = Number.parseFloat(formData.buy_price) || 0
                    const sell = Number.parseFloat(formData.sell_price) || 0
                    const profit = sell - inv
                    const marginPct = inv > 0 ? ((profit / inv) * 100).toFixed(1) : '0.0'
                    const isPositive = profit > 0
                    return (
                      <>
                        <span className={`font-semibold ${isPositive ? 'text-green-500' : 'text-red-500'}`}>
                          Rs. {profit.toLocaleString()}
                        </span>
                        <span className={`text-xs px-2 py-0.5 rounded-full ${isPositive ? 'bg-green-500/10 text-green-500' : 'bg-red-500/10 text-red-500'}`}>
                          {isPositive ? '+' : ''}{marginPct}%
                        </span>
                      </>
                    )
                  })()}
                </div>
              )}

              {/* Margin 3: Discount Impact */}
              {formData.sell_price && formData.discount_price && (
                <div className="flex items-center gap-3 px-3 py-2 rounded-lg bg-orange-500/5 border border-orange-500/20 text-sm">
                  <span className="text-muted-foreground whitespace-nowrap">Discount Impact:</span>
                  {(() => {
                    const sell = Number.parseFloat(formData.sell_price) || 0
                    const discountPrice = Number.parseFloat(formData.discount_price) || 0
                    const inv = Number.parseFloat(formData.buy_price) || 0
                    
                    const discountAmt = sell - discountPrice
                    const discountPct = sell > 0 ? ((discountAmt / sell) * 100).toFixed(1) : '0.0'
                    
                    const newProfit = discountPrice - inv
                    const newMarginPct = inv > 0 ? ((newProfit / inv) * 100).toFixed(1) : '0.0'
                    const isPositive = newProfit > 0
                    
                    return (
                      <div className="flex items-center gap-4 flex-wrap">
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-muted-foreground">Off:</span>
                          <span className="font-semibold text-orange-500">-Rs. {discountAmt.toLocaleString()}</span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-orange-500/10 text-orange-500">{discountPct}%</span>
                        </div>
                        {inv > 0 && (
                          <div className="flex items-center gap-2 border-l border-orange-500/20 pl-4">
                            <span className="text-xs text-muted-foreground">New Profit:</span>
                            <span className={`font-semibold ${isPositive ? 'text-green-500' : 'text-red-500'}`}>
                              Rs. {newProfit.toLocaleString()}
                            </span>
                            <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${isPositive ? 'bg-green-500/10 text-green-500' : 'bg-red-500/10 text-red-500'}`}>
                              {isPositive ? '+' : ''}{newMarginPct}%
                            </span>
                          </div>
                        )}
                      </div>
                    )
                  })()}
                </div>
              )}
            </div>

            {/* Product Variants - Only for Phones */}
            {IS_PHONE_CATEGORY && (
              <div className="space-y-4">
                <div className="flex items-center justify-between border-b border-border pb-2">
                  <h3 className="text-lg font-semibold">Product Variants</h3>
                  <span className="text-xs text-muted-foreground">Use "Auto Search & Fill" above to auto-populate</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Configure storage, RAM (non-iPhone), and color options with price adjustments. Base price + adjustments = final price.
                </p>

                {/* Storage Options */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="block text-sm font-semibold">Storage Options</label>
                    <Button type="button" variant="outline" size="sm" onClick={addStorageOption} className="gap-1">
                      <Plus className="w-3 h-3" />
                      Add Storage
                    </Button>
                  </div>
                  <div className="space-y-2">
                    {(formData.variants?.storage || []).map((storage, index) => (
                      <div key={index} className="flex gap-2 items-center">
                        <Input
                          type="text"
                          placeholder="128GB"
                          value={storage.value}
                          onChange={(e) => updateStorageOption(index, "value", e.target.value)}
                          className="flex-1"
                        />
                        <div className="relative w-32">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-xs">Rs.</span>
                          <Input
                            type="number"
                            placeholder="Price"
                            value={(Number.parseFloat(formData.price) || 0) + (storage.price_adjustment || 0)}
                            onChange={(e) => {
                              const newPrice = Number.parseFloat(e.target.value) || 0
                              const basePrice = Number.parseFloat(formData.price) || 0
                              updateStorageOption(index, "price_adjustment", newPrice - basePrice)
                            }}
                            className="pl-8"
                            step="0.01"
                          />
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          onClick={() => removeStorageOption(index)}
                          className="text-destructive h-10 w-10 shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* RAM Options */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="block text-sm font-semibold">RAM Options</label>
                    <Button type="button" variant="outline" size="sm" onClick={addRAMOption} className="gap-1">
                      <Plus className="w-3 h-3" />
                      Add RAM
                    </Button>
                  </div>
                  <div className="space-y-2">
                    {(formData.variants?.ram || []).map((ram, index) => (
                      <div key={index} className="flex gap-2 items-center">
                        <Input
                          type="text"
                          placeholder="8GB"
                          value={ram.value}
                          onChange={(e) => updateRAMOption(index, "value", e.target.value)}
                          className="flex-1"
                        />
                        <div className="relative w-32">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-xs">Rs.</span>
                          <Input
                            type="number"
                            placeholder="Price"
                            value={(Number.parseFloat(formData.price) || 0) + (ram.price_adjustment || 0)}
                            onChange={(e) => {
                              const newPrice = Number.parseFloat(e.target.value) || 0
                              const basePrice = Number.parseFloat(formData.price) || 0
                              updateRAMOption(index, "price_adjustment", newPrice - basePrice)
                            }}
                            className="pl-8"
                            step="0.01"
                          />
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          onClick={() => removeRAMOption(index)}
                          className="text-destructive h-10 w-10 shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Color Options */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="block text-sm font-semibold">Color Options</label>
                    <Button type="button" variant="outline" size="sm" onClick={addColorOption} className="gap-1">
                      <Plus className="w-3 h-3" />
                      Add Color
                    </Button>
                  </div>
                  <div className="space-y-2">
                    {(formData.variants?.color || []).map((color, index) => (
                      <div key={index} className="flex gap-2 items-center">
                        <Input
                          type="text"
                          placeholder="Silver"
                          value={color.value}
                          onChange={(e) => updateColorOption(index, "value", e.target.value)}
                          className="flex-1"
                        />
                        <Input
                          type="color"
                          value={color.hex || "#000000"}
                          onChange={(e) => updateColorOption(index, "hex", e.target.value)}
                          className="w-12 h-10 p-1 bg-transparent"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          onClick={() => removeColorOption(index)}
                          className="text-destructive h-10 w-10 shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Category-Specific Specifications */}
            {categoryFields && (
              <div className="space-y-4">
                <h3 className="text-lg font-semibold border-b border-border pb-2">{categoryFields.label}</h3>
                <div className="grid grid-cols-2 gap-4">
                  {categoryFields.fields.map((field) => {
                    const isApple = String(formData.brand || '').trim().toLowerCase() === 'apple'
                    const isRamField = field.key === 'ram'
                    const isRequired = field.required && !(isApple && isRamField)

                    return (
                      <div key={field.key}>
                        <label className="block text-sm font-semibold mb-2">
                          {field.label} {isRequired && '*'}
                        </label>
                        {field.type === 'select' ? (
                          <select
                            id={`spec-${field.key}`}
                            value={formData.specs[field.key] || ''}
                            onChange={(e) => handleSpecChange(field.key, e.target.value)}
                            className="w-full px-3 py-2 border border-border rounded-lg bg-background"
                            required={isRequired}
                            aria-label={`Select ${field.label}`}
                          >
                            <option value="">Select {field.label}</option>
                            {field.options?.map((option) => (
                              <option key={option} value={option}>
                                {option}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <Input
                            type={field.type}
                            value={formData.specs[field.key] || ''}
                            onChange={(e) => handleSpecChange(field.key, e.target.value)}
                            placeholder={field.placeholder}
                            required={isRequired}
                          />
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Images */}
            <div className="space-y-4">
              <h3 className="text-lg font-semibold border-b border-border pb-2">Product Images</h3>

              {/* File Upload */}
              <div>
                <label className="block text-sm font-semibold mb-2">Upload Images</label>
                <div className="flex gap-2">
                  <label className="flex-1">
                    <input
                      type="file"
                      accept="image/jpeg,image/jpg,image/png,image/webp"
                      multiple
                      onChange={handleFileUpload}
                      disabled={uploading || loading}
                      className="hidden"
                      id="image-upload"
                    />
                    <div className={`flex items-center justify-center gap-2 px-4 py-3 border-2 border-dashed border-border rounded-lg bg-background hover:bg-muted cursor-pointer transition-colors ${uploading ? 'opacity-50 cursor-not-allowed' : ''}`}>
                      {uploading ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span className="text-sm">Uploading images...</span>
                        </>
                      ) : (
                        <>
                          <Upload className="w-5 h-5" />
                          <span className="text-sm">Click to upload or drag and drop</span>
                        </>
                      )}
                    </div>
                  </label>
                </div>
                <p className="text-xs text-muted-foreground mt-2">
                  Supported formats: JPG, PNG, WebP. Max size: 5MB per image. You can select multiple images at once.
                </p>
              </div>

              {/* Image URL Input (Alternative method) */}
              <div>
                <label className="block text-sm font-semibold mb-2">Or Add Image URL</label>
                <div className="flex gap-2">
                  <Input
                    type="text"
                    value={formData.image}
                    onChange={(e) => setFormData(prev => ({ ...prev, image: e.target.value }))}
                    placeholder="/iphone-15-pro-max.png or https://example.com/image.jpg"
                  />
                  <Button
                    type="button"
                    onClick={handleImageAdd}
                    disabled={!formData.image.trim()}
                    className="gap-2"
                    aria-label="Add image from URL"
                    title="Add image from URL"
                  >
                    <Plus className="w-4 h-4" />
                    Add URL
                  </Button>
                </div>
              </div>

              {formData.images.length > 0 && (
                <div className="space-y-2">
                  <label className="block text-sm font-semibold">Product Images ({formData.images.length})</label>
                  <div className="grid grid-cols-3 gap-2">
                    {formData.images.map((img, index) => (
                      <div key={index} className="relative group">
                        <img
                          src={img}
                          alt={`Product ${index + 1}`}
                          className="w-full h-24 object-cover rounded-lg border border-border"
                          onError={(e) => {
                            (e.target as HTMLImageElement).src = '/placeholder.svg'
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => handleImageRemove(index)}
                          className="absolute top-1 right-1 p-1 bg-red-500 text-white rounded-full opacity-0 group-hover:opacity-100 transition-opacity"
                          aria-label={`Remove image ${index + 1}`}
                          title="Remove image"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                        {index === 0 && (
                          <span className="absolute bottom-1 left-1 px-2 py-0.5 bg-primary text-primary-foreground text-xs rounded">
                            Primary
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Description */}
            <div className="space-y-4">
              <h3 className="text-lg font-semibold border-b border-border pb-2">Description</h3>
              <div>
                <label className="block text-sm font-semibold mb-2">Product Description</label>
                <textarea
                  name="description"
                  value={formData.description}
                  onChange={handleChange}
                  placeholder="Detailed product description..."
                  rows={4}
                  className="w-full px-3 py-2 border border-border rounded-lg bg-background"
                />
              </div>
            </div>

            {/* Home Page Visibility */}
            <div className="space-y-4">
              <h3 className="text-lg font-semibold border-b border-border pb-2">Home Page</h3>
              <div className="flex items-center gap-2">
                <input
                  id="is_featured"
                  type="checkbox"
                  checked={formData.is_featured}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      is_featured: e.target.checked,
                    }))
                  }
                  className="w-4 h-4"
                />
                <label htmlFor="is_featured" className="text-sm">
                  Show this product in the <span className="font-semibold">Featured Products</span> section on the home
                  page
                </label>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex gap-3 pt-4 border-t border-border">
              <Button type="submit" className="flex-1" disabled={loading}>
                {loading ? "Saving..." : editingProductId ? "Update Product" : "Add Product"}
              </Button>
              <Button type="button" variant="outline" onClick={onClose} className="flex-1 bg-transparent" disabled={loading}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </motion.div>

      {/* Add New Brand dialog - replaces the old "Other" brand option */}
      {showAddBrand && (
        <div
          className="fixed inset-0 bg-black/60 z-[60] flex items-center justify-center p-4"
          onClick={() => { if (!addingBrand) setShowAddBrand(false) }}
        >
          <motion.div
            initial={{ scale: 0.95, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            className="bg-card border border-border rounded-lg p-6 w-full max-w-md"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-bold">Add New Brand</h3>
              <button
                type="button"
                onClick={() => setShowAddBrand(false)}
                className="p-1 hover:bg-muted rounded-lg disabled:opacity-50"
                disabled={addingBrand}
                aria-label="Close add brand dialog"
                title="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs text-muted-foreground mb-4">
              Type the real manufacturer name. Its models are looked up automatically and
              added to the Model list. If no models are found you can still type the model
              name yourself.
            </p>

            <label htmlFor="new-brand-name" className="block text-sm font-semibold mb-2">
              Brand Name *
            </label>
            <Input
              id="new-brand-name"
              type="text"
              value={newBrandName}
              onChange={(e) => setNewBrandName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault()
                  if (!addingBrand) handleAddBrand()
                }
              }}
              placeholder="e.g. Infinix, Tecno, itel, ZTE"
              autoFocus
              disabled={addingBrand}
            />

            {brandStatus && (
              <p className="text-xs text-muted-foreground mt-2 flex items-center gap-2">
                <Loader2 className="w-3 h-3 animate-spin" />
                {brandStatus}
              </p>
            )}

            <div className="flex gap-3 mt-6">
              <Button
                type="button"
                className="flex-1"
                onClick={handleAddBrand}
                disabled={addingBrand || newBrandName.trim().length < 2}
              >
                {addingBrand ? "Working..." : "Add Brand & Find Models"}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="flex-1 bg-transparent"
                onClick={() => setShowAddBrand(false)}
                disabled={addingBrand}
              >
                Cancel
              </Button>
            </div>
          </motion.div>
        </div>
      )}
    </motion.div>
  )
}
