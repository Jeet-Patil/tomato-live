-- 002_add_order_items.sql
-- Adds JSONB items column to orders to store validated order line items.

ALTER TABLE orders
  ADD COLUMN items JSONB NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(items) = 'array');
