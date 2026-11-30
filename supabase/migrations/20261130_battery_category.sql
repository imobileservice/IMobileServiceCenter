-- ============================================================
-- BATTERY CATEGORY
-- ============================================================
-- Phone batteries, matched to phones the same way as Display, On Off Ribbon
-- and Charging PCB. Only adds the category: no product or stock is touched.
--
-- Safe to run more than once, and does nothing if a battery category exists.

INSERT INTO categories (name, slug, description, field_config, is_active, sort_order)
SELECT
  'Battery',
  'battery',
  'Mobile phone batteries',
  '{
    "fields": [
      {"key": "brand", "label": "Brand", "type": "select", "options": ["Apple", "Samsung", "Xiaomi", "Redmi", "Poco", "Oppo", "Vivo", "Realme", "OnePlus", "Huawei", "Honor", "Sony", "Asus", "Motorola", "Google", "Nokia", "Nothing", "Infinix", "Tecno", "Itel", "ZTE", "Other"], "required": true},
      {"key": "model", "label": "Model", "type": "text", "placeholder": "e.g., Redmi Note 10", "required": true},
      {"key": "original", "label": "Is Original?", "type": "select", "options": ["Original", "High Copy"], "required": false},
      {"key": "capacity", "label": "Capacity (mAh)", "type": "text", "placeholder": "e.g., 5000", "required": false}
    ]
  }'::jsonb,
  true,
  3
WHERE NOT EXISTS (
  SELECT 1 FROM categories WHERE slug ~* '(^|-)batter(y|ies)(-|$)' OR name ~* '^\s*batter(y|ies)\s*$'
);

NOTIFY pgrst, 'reload schema';
