-- v139: warehouse list, chosen on an invoice. No stock movement.
-- Run on the DEV database first; run on live only when this goes live.
CREATE TABLE IF NOT EXISTS warehouses (
  id         serial PRIMARY KEY,
  name       text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE warehouses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS warehouses_admin_all ON warehouses;
CREATE POLICY warehouses_admin_all ON warehouses FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());
INSERT INTO warehouses (name) VALUES
  ('Main Warehouse'), ('Dammam'), ('Jeddah'), ('Riyadh'), ('Khobar'), ('Jubail'), ('Faheem Van'), ('Roshan Van')
ON CONFLICT (name) DO NOTHING;
-- The name is copied onto the invoice, so deleting a warehouse never changes old invoices.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS warehouse_name text;
NOTIFY pgrst, 'reload schema';
