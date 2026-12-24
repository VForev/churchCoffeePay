-- =====================================================================================
-- supabase-secure-payments-rollback.sql — EMERGENCY ONLY
-- =====================================================================================
-- Puts back the old "anyone with the public key can do anything" policies that
-- supabase-secure-payments.sql replaced. Use it only if, after running that file, an
-- admin page can't save and there is no time to work out why (e.g. your admin login
-- isn't in staff_users — the fix for THAT is one line, see the bottom of this file).
--
-- It does NOT remove the new columns, place_order(), or pending_checkouts, so build 2.1
-- keeps taking payments safely through the server. What it re-opens is the hole where
-- a browser could write orders and prices directly. Re-run supabase-secure-payments.sql
-- as soon as the problem is understood.
-- =====================================================================================

DROP TRIGGER IF EXISTS trg_guard_order_money ON orders;

DO $$
DECLARE t TEXT; p RECORD;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'orders', 'order_items', 'order_item_modifiers',
    'categories', 'menu_items', 'modifier_groups', 'modifiers', 'item_modifier_groups',
    'item_modifier_overrides', 'events', 'event_item_prices', 'event_modifier_prices',
    'shop_settings', 'ordering_hours', 'specialty_drink', 'theme_settings', 'label_settings',
    'coupons', 'code_uses', 'access_codes', 'inventory_items', 'inventory_log', 'item_ingredients'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
        EXECUTE format('DROP POLICY %I ON %I', p.policyname, t);
      END LOOP;
      EXECUTE format('CREATE POLICY "Allow all access" ON %I FOR ALL USING (TRUE) WITH CHECK (TRUE)', t);
    END IF;
  END LOOP;
END $$;

GRANT UPDATE ON menu_items, modifiers TO anon;

NOTIFY pgrst, 'reload schema';

-- -------------------------------------------------------------------------------------
-- The usual real problem: "I'm logged in to /admin but nothing saves."
-- Your login isn't on the admin list. Instead of rolling back, run this with your email:
--
--   INSERT INTO staff_users (user_id, role)
--   SELECT id, 'admin' FROM auth.users WHERE email = 'you@example.com'
--   ON CONFLICT (user_id) DO UPDATE SET role = 'admin';
-- -------------------------------------------------------------------------------------
