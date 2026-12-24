-- =====================================================================================
-- supabase-secure-payments.sql — orders are made by the server, after payment
-- =====================================================================================
--
-- REQUIRED for build 2.1. Run it once in Supabase → SQL Editor → New query → Run.
-- Safe to re-run. Run supabase-codes.sql first (this file checks, and stops if not).
--
-- What it changes, in plain words:
--
--   1. A browser can no longer create an order. Only the server can, and the server
--      only does it after Stripe says the card was charged the amount the SERVER worked
--      out — or when the server itself worked out the order is free. Before this, anyone
--      holding the public key (it is in every page) could write a "paid" order without
--      paying, or rewrite an order's total.
--
--   2. Prices, events, codes, hours and settings can only be CHANGED by a signed-in
--      admin. Everyone can still READ the menu (that is what the menu is). Before this,
--      anyone could switch on an "Everything free" event or read every coupon code.
--
--   3. Events get real pricing modes: normal / everything free / percent off / custom
--      prices per drink and add-in.
--
--   4. Orders remember how they were paid for — event pricing mode, why they were free,
--      the menu value, Stripe's fee, refunds — so /admin can report on it.
--
-- What it deliberately does NOT change: the barista board still works without a
-- login (moving cards, flagging issues, 86-ing a drink, the × button). Making staff
-- screens require a login is a separate step; see STRIPE-SETUP.md.
--
-- IF SOMETHING GOES WRONG: supabase-secure-payments-rollback.sql puts the old
-- "anyone can do anything" policies back. It does not undo the new columns.
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- 0. PRE-FLIGHT
-- -------------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'coupons' AND column_name = 'unlocks_ordering'
  ) THEN
    RAISE EXCEPTION 'Run supabase-codes.sql first, then run this file again.';
  END IF;
END $$;

-- -------------------------------------------------------------------------------------
-- 1. WHO IS AN ADMIN
-- -------------------------------------------------------------------------------------
-- "Signed in" is not the same as "admin": if sign-ups are on in Supabase Auth, anyone
-- can make themselves a user with the public key. So admin rights come from this list.
-- Every user that exists right now is an admin already (today only admins have logins).
-- To add a new admin later: Auth → Users → Add user, then run
--   INSERT INTO staff_users (user_id) SELECT id FROM auth.users WHERE email = 'them@example.com';
CREATE TABLE IF NOT EXISTS staff_users (
  user_id    UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'barista')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE staff_users ENABLE ROW LEVEL SECURITY;  -- no policies: nobody reads it directly

INSERT INTO staff_users (user_id, role)
SELECT id, 'admin' FROM auth.users
ON CONFLICT (user_id) DO NOTHING;

CREATE OR REPLACE FUNCTION is_admin() RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM staff_users WHERE user_id = auth.uid() AND role = 'admin');
$$;

-- -------------------------------------------------------------------------------------
-- 2. ORDER COLUMNS
-- -------------------------------------------------------------------------------------
-- Columns from earlier optional migrations, so the server can always write them.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS device_id     TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS giving_intent BOOLEAN;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_priority   BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS item_count    INT;

-- New: how this order was priced and paid, for /admin.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pricing_mode    TEXT;            -- event mode when placed; NULL = no event
ALTER TABLE orders ADD COLUMN IF NOT EXISTS free_reason     TEXT;            -- 'event' | 'code' | 'write_in' | 'menu' | NULL (paid)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS list_subtotal   DECIMAL(10,2);   -- the same drinks at menu prices
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_fee      DECIMAL(10,2);   -- Stripe's fee, once known
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_net      DECIMAL(10,2);   -- what reached the bank, once known
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method  TEXT;            -- 'card' | 'apple_pay' | 'google_pay' | 'link' …
ALTER TABLE orders ADD COLUMN IF NOT EXISTS card_brand      TEXT;            -- 'visa' … (never the number)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_amount DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_at     TIMESTAMPTZ;

-- The drink's menu price, next to what was actually charged for it (item_price).
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS list_price DECIMAL(10,2);

-- One Stripe payment can only ever be one order. This is what makes "the phone and the
-- webhook both finish the same payment at once" create one order, not two.
DO $$
BEGIN
  IF EXISTS (
    SELECT stripe_payment_id FROM orders WHERE stripe_payment_id IS NOT NULL
     GROUP BY stripe_payment_id HAVING count(*) > 1
  ) THEN
    RAISE NOTICE 'Some existing orders share a Stripe payment id; the unique index was NOT created. Ask for help before going live.';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_stripe_payment_id
      ON orders(stripe_payment_id) WHERE stripe_payment_id IS NOT NULL;
  END IF;
END $$;

-- -------------------------------------------------------------------------------------
-- 3. EVENT PRICING MODES
-- -------------------------------------------------------------------------------------
ALTER TABLE events ADD COLUMN IF NOT EXISTS pricing_mode TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE events ADD COLUMN IF NOT EXISTS sale_percent DECIMAL(5,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_pricing_mode_check') THEN
    ALTER TABLE events ADD CONSTRAINT events_pricing_mode_check
      CHECK (pricing_mode IN ('normal', 'free', 'sale', 'custom'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_sale_percent_check') THEN
    ALTER TABLE events ADD CONSTRAINT events_sale_percent_check
      CHECK (sale_percent >= 0 AND sale_percent <= 100);
  END IF;
END $$;

-- Existing "Everything free" events keep meaning exactly that.
UPDATE events SET pricing_mode = 'free' WHERE is_all_free AND pricing_mode = 'normal';

-- is_all_free stays in step with the mode, for anything that still reads it. Whichever
-- of the two a save actually changed wins — so a page from before this build, which
-- only knows the "Everything free" tickbox, still turns a free event on and off.
CREATE OR REPLACE FUNCTION sync_event_is_all_free() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  mode_changed BOOLEAN := FALSE;
  free_changed BOOLEAN := FALSE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    free_changed := coalesce(NEW.is_all_free, FALSE);
  ELSE
    mode_changed := NEW.pricing_mode IS DISTINCT FROM OLD.pricing_mode;
    free_changed := NEW.is_all_free IS DISTINCT FROM OLD.is_all_free;
  END IF;
  IF free_changed AND NOT mode_changed THEN
    IF NEW.is_all_free THEN
      NEW.pricing_mode := 'free';
    ELSIF NEW.pricing_mode = 'free' THEN
      NEW.pricing_mode := 'normal';
    END IF;
  END IF;
  NEW.is_all_free := (NEW.pricing_mode = 'free');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_sync_event_is_all_free ON events;
CREATE TRIGGER trg_sync_event_is_all_free
  BEFORE INSERT OR UPDATE ON events
  FOR EACH ROW EXECUTE FUNCTION sync_event_is_all_free();

-- Only one event can be running. If more than one is active right now, keep the newest.
UPDATE events SET is_active = FALSE
 WHERE is_active
   AND id <> (SELECT id FROM events WHERE is_active ORDER BY created_at DESC LIMIT 1);
CREATE UNIQUE INDEX IF NOT EXISTS uq_events_one_active ON events ((TRUE)) WHERE is_active;

-- So every open menu re-prices the moment an event is switched on or off.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['events', 'event_item_prices', 'event_modifier_prices'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE %I', t);
    END IF;
  END LOOP;
END $$;

-- -------------------------------------------------------------------------------------
-- 4. CHECKOUTS WAITING ON A CARD
-- -------------------------------------------------------------------------------------
-- When an order costs money, the server writes the order it WILL make here, asks Stripe
-- for exactly `amount_cents`, and only turns this row into a real order once Stripe says
-- that payment succeeded. Nobody but the server can read or write it.
CREATE TABLE IF NOT EXISTS pending_checkouts (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  status                   TEXT NOT NULL DEFAULT 'awaiting_payment'
                           CHECK (status IN ('awaiting_payment', 'processing', 'completed', 'failed', 'cancelled')),
  amount_cents             INT NOT NULL CHECK (amount_cents > 0),
  order_source             TEXT NOT NULL CHECK (order_source IN ('counter', 'mobile')),
  payload                  JSONB NOT NULL,       -- the order and drinks to create, priced by the server
  stripe_payment_intent_id TEXT UNIQUE,
  order_id                 UUID REFERENCES orders(id) ON DELETE SET NULL,
  processing_at            TIMESTAMPTZ,          -- when a finisher claimed it (a stale claim can be re-taken)
  client_key               TEXT,                 -- hashed IP, only for the card-testing limit
  last_error               TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_checkouts_recent ON pending_checkouts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pending_checkouts_client ON pending_checkouts(client_key, created_at DESC);
ALTER TABLE pending_checkouts ENABLE ROW LEVEL SECURITY;  -- no policies: server only

-- -------------------------------------------------------------------------------------
-- 5. THE SPAM LIMIT NEVER REFUSES AN ORDER THAT HAS ALREADY BEEN PAID FOR
-- -------------------------------------------------------------------------------------
-- Same function as supabase-order-rate-limit.sql, with one new first rule. The server
-- checks the limit BEFORE asking Stripe for money; by the time a paid order is written
-- the money has moved, and refusing it then would be a charged customer with no drink.
-- Only the server can write a 'paid' order now (section 7), so this can't be abused.
CREATE OR REPLACE FUNCTION enforce_order_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  cfg          RECORD;
  window_start TIMESTAMPTZ;
  recent_count INT;
  who          TEXT;
BEGIN
  IF NEW.payment_status = 'paid' THEN
    RETURN NEW;
  END IF;

  IF NEW.order_source = 'counter' THEN
    RETURN NEW;
  END IF;

  SELECT spam_limit_enabled, spam_max_orders, spam_window_minutes
    INTO cfg FROM shop_settings WHERE id = 1;

  IF NOT FOUND OR cfg.spam_limit_enabled IS NOT TRUE OR coalesce(cfg.spam_max_orders, 0) <= 0 THEN
    RETURN NEW;
  END IF;

  window_start := now() - make_interval(mins => GREATEST(coalesce(cfg.spam_window_minutes, 10), 1));

  SELECT count(*) INTO recent_count
    FROM orders o
   WHERE o.created_at >= window_start
     AND o.order_source <> 'counter'
     AND o.status <> 'cancelled'
     AND (
           (NEW.device_id IS NOT NULL AND o.device_id = NEW.device_id)
           OR lower(btrim(o.customer_name)) = lower(btrim(NEW.customer_name))
         );

  IF recent_count >= cfg.spam_max_orders THEN
    who := coalesce(nullif(btrim(NEW.customer_name), ''), 'this device');
    RAISE EXCEPTION
      'ORDER_RATE_LIMIT: % already has % orders in the last % minutes.',
      who, recent_count, cfg.spam_window_minutes
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

-- The trigger may not exist on a shop that never ran supabase-order-rate-limit.sql.
-- Those three settings columns must exist for the function to compile at run time.
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS spam_limit_enabled  BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS spam_max_orders     INT NOT NULL DEFAULT 3;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS spam_window_minutes INT NOT NULL DEFAULT 10;
DROP TRIGGER IF EXISTS trg_enforce_order_rate_limit ON orders;
CREATE TRIGGER trg_enforce_order_rate_limit
  BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION enforce_order_rate_limit();

-- -------------------------------------------------------------------------------------
-- 6. place_order(): THE ONLY WAY AN ORDER IS CREATED
-- -------------------------------------------------------------------------------------
-- Called by the server (service role) only. Writes the order, every drink and every
-- add-in in ONE transaction, so the barista board and the print agent never see an
-- order with half its drinks — and either everything lands or nothing does.
--
-- p_order: the orders row (customer_name, subtotal, discount_amount, tip_amount, total,
--          payment_status, stripe_payment_id, coupon_id, event_id, order_source,
--          device_id, giving_intent, is_priority, pricing_mode, free_reason,
--          list_subtotal), plus optional "code_uses": [{coupon_id, code, unlocked,
--          priority, discount_amount}] and "enforce_code_ids": [uuid] (codes whose max
--          uses must be checked inside this transaction — free orders only).
-- p_items: [{menu_item_id, quantity, item_price, list_price, special_instructions,
--           modifiers: [{modifier_id, price_adjustment}]}]
--
-- Returns the order id. If an order already exists for this Stripe payment, returns
-- that one instead of making a second.
CREATE OR REPLACE FUNCTION place_order(p_order JSONB, p_items JSONB)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id  UUID;
  v_item_id   UUID;
  v_item      JSONB;
  v_mod       JSONB;
  v_use       JSONB;
  v_pi        TEXT := nullif(p_order->>'stripe_payment_id', '');
  v_code_id   UUID;
  v_count     INT := 0;
  v_coupon    RECORD;
BEGIN
  IF v_pi IS NOT NULL THEN
    SELECT id INTO v_order_id FROM orders WHERE stripe_payment_id = v_pi;
    IF FOUND THEN RETURN v_order_id; END IF;
  END IF;

  -- Max uses, checked under a row lock so two phones can't both take a code's last use.
  -- Only for free orders: a paid order's code was checked before the card was charged,
  -- and refusing it now would strand the money.
  IF jsonb_typeof(p_order->'enforce_code_ids') = 'array' THEN
    FOR v_code_id IN SELECT (jsonb_array_elements_text(p_order->'enforce_code_ids'))::uuid LOOP
      SELECT id, code, max_uses, times_used, is_active, expires_at
        INTO v_coupon FROM coupons WHERE id = v_code_id FOR UPDATE;
      IF NOT FOUND OR NOT v_coupon.is_active
         OR (v_coupon.expires_at IS NOT NULL AND v_coupon.expires_at < now())
         OR (v_coupon.max_uses IS NOT NULL AND v_coupon.max_uses > 0 AND v_coupon.times_used >= v_coupon.max_uses) THEN
        RAISE EXCEPTION 'CODE_UNAVAILABLE: %', coalesce(v_coupon.code, 'code') USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;
  END IF;

  BEGIN
    INSERT INTO orders (
      customer_name, status, subtotal, discount_amount, tip_amount, total,
      payment_status, stripe_payment_id, coupon_id, event_id, order_source,
      device_id, giving_intent, is_priority, pricing_mode, free_reason, list_subtotal,
      item_count
    ) VALUES (
      p_order->>'customer_name',
      'pending',
      coalesce((p_order->>'subtotal')::numeric, 0),
      coalesce((p_order->>'discount_amount')::numeric, 0),
      coalesce((p_order->>'tip_amount')::numeric, 0),
      coalesce((p_order->>'total')::numeric, 0),
      p_order->>'payment_status',
      v_pi,
      nullif(p_order->>'coupon_id', '')::uuid,
      nullif(p_order->>'event_id', '')::uuid,
      p_order->>'order_source',
      nullif(p_order->>'device_id', ''),
      (p_order->>'giving_intent')::boolean,
      coalesce((p_order->>'is_priority')::boolean, FALSE),
      nullif(p_order->>'pricing_mode', ''),
      nullif(p_order->>'free_reason', ''),
      (p_order->>'list_subtotal')::numeric,
      jsonb_array_length(p_items)
    )
    RETURNING id INTO v_order_id;
  EXCEPTION WHEN unique_violation THEN
    -- The other finisher (phone or webhook) got there first. Theirs is the order.
    SELECT id INTO v_order_id FROM orders WHERE stripe_payment_id = v_pi;
    IF v_order_id IS NULL THEN RAISE; END IF;
    RETURN v_order_id;
  END;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    INSERT INTO order_items (order_id, menu_item_id, quantity, item_price, list_price, special_instructions)
    VALUES (
      v_order_id,
      (v_item->>'menu_item_id')::uuid,
      (v_item->>'quantity')::int,
      (v_item->>'item_price')::numeric,
      (v_item->>'list_price')::numeric,
      nullif(v_item->>'special_instructions', '')
    )
    RETURNING id INTO v_item_id;
    v_count := v_count + 1;

    IF jsonb_typeof(v_item->'modifiers') = 'array' THEN
      FOR v_mod IN SELECT * FROM jsonb_array_elements(v_item->'modifiers') LOOP
        INSERT INTO order_item_modifiers (order_item_id, modifier_id, price_adjustment)
        VALUES (v_item_id, (v_mod->>'modifier_id')::uuid, coalesce((v_mod->>'price_adjustment')::numeric, 0));
      END LOOP;
    END IF;
  END LOOP;

  -- Who used which code. Best-effort: a missing report line must never lose an order.
  IF jsonb_typeof(p_order->'code_uses') = 'array' THEN
    BEGIN
      FOR v_use IN SELECT * FROM jsonb_array_elements(p_order->'code_uses') LOOP
        INSERT INTO code_uses (coupon_id, code, order_id, customer_name, order_source, unlocked, priority, discount_amount)
        VALUES (
          nullif(v_use->>'coupon_id', '')::uuid,
          v_use->>'code',
          v_order_id,
          p_order->>'customer_name',
          p_order->>'order_source',
          coalesce((v_use->>'unlocked')::boolean, FALSE),
          coalesce((v_use->>'priority')::boolean, FALSE),
          coalesce((v_use->>'discount_amount')::numeric, 0)
        );
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'place_order: code_uses not recorded for %: %', v_order_id, SQLERRM;
    END;
  END IF;

  -- Stock. One UPDATE per ingredient, subtracting in the database, so two orders at the
  -- same moment both count (the old read-then-write in the browser lost one of them).
  BEGIN
    WITH uses AS (
      SELECT ii.inventory_item_id, ii.quantity_used * oi.quantity AS amount
        FROM order_items oi
        JOIN item_ingredients ii ON ii.menu_item_id = oi.menu_item_id
       WHERE oi.order_id = v_order_id
      UNION ALL
      SELECT ii.inventory_item_id, ii.quantity_used * oi.quantity
        FROM order_items oi
        JOIN order_item_modifiers m ON m.order_item_id = oi.id
        JOIN item_ingredients ii ON ii.modifier_id = m.modifier_id
       WHERE oi.order_id = v_order_id
    ), totals AS (
      SELECT inventory_item_id, sum(amount) AS amount FROM uses GROUP BY inventory_item_id
    ), upd AS (
      UPDATE inventory_items inv SET current_stock = inv.current_stock - t.amount
        FROM totals t WHERE inv.id = t.inventory_item_id
      RETURNING inv.id, t.amount
    )
    INSERT INTO inventory_log (inventory_item_id, change_amount, reason, order_id)
    SELECT id, -amount, 'order', v_order_id FROM upd;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'place_order: inventory not deducted for %: %', v_order_id, SQLERRM;
  END;

  UPDATE orders SET item_count = v_count WHERE id = v_order_id;
  RETURN v_order_id;
END;
$$;

REVOKE ALL ON FUNCTION place_order(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION place_order(JSONB, JSONB) TO service_role;

-- -------------------------------------------------------------------------------------
-- 7. WHO MAY DO WHAT
-- -------------------------------------------------------------------------------------
-- A small helper so every table below reads the same way. Drops the old wide-open
-- policy and any policy this file made last time, then states the new ones.
CREATE OR REPLACE FUNCTION _lotg_reset_policies(t TEXT) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE p RECORD;
BEGIN
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
    EXECUTE format('DROP POLICY %I ON %I', p.policyname, t);
  END LOOP;
END $$;

-- 7a. Orders: everyone may READ (the lobby TV, the queue wait, realtime), the barista
-- board may UPDATE (status, issues, labels — the money columns are guarded below) and
-- DELETE (the ×). Nobody but the server may INSERT: there is no insert policy at all.
SELECT _lotg_reset_policies('orders');
CREATE POLICY orders_read   ON orders FOR SELECT USING (TRUE);
CREATE POLICY orders_update ON orders FOR UPDATE USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY orders_delete ON orders FOR DELETE USING (TRUE);

SELECT _lotg_reset_policies('order_items');
CREATE POLICY order_items_read ON order_items FOR SELECT USING (TRUE);

SELECT _lotg_reset_policies('order_item_modifiers');
CREATE POLICY order_item_modifiers_read ON order_item_modifiers FOR SELECT USING (TRUE);

-- The money on an order can't be changed from a browser, by anyone — not the barista
-- board, not a signed-in admin. Only the server (refunds, fees) changes these.
CREATE OR REPLACE FUNCTION guard_order_money() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE k TEXT;
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    FOREACH k IN ARRAY ARRAY[
      'subtotal', 'discount_amount', 'tip_amount', 'total', 'payment_status',
      'stripe_payment_id', 'coupon_id', 'event_id', 'order_source', 'is_priority',
      'customer_name', 'device_id', 'giving_intent', 'pricing_mode', 'free_reason',
      'list_subtotal', 'stripe_fee', 'stripe_net', 'payment_method', 'card_brand',
      'refunded_amount', 'refunded_at', 'item_count', 'created_at'
    ] LOOP
      IF to_jsonb(NEW) -> k IS DISTINCT FROM to_jsonb(OLD) -> k THEN
        RAISE EXCEPTION 'ORDER_LOCKED: % can only be changed by the server', k USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_order_money ON orders;
CREATE TRIGGER trg_guard_order_money BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION guard_order_money();

-- 7b. The menu, events, hours, settings, looks: everyone reads, only an admin changes.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'categories', 'menu_items', 'modifier_groups', 'modifiers', 'item_modifier_groups',
    'item_modifier_overrides', 'events', 'event_item_prices', 'event_modifier_prices',
    'shop_settings', 'ordering_hours', 'specialty_drink', 'theme_settings', 'label_settings'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      PERFORM _lotg_reset_policies(t);
      EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (TRUE)', t || '_read', t);
      EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin())', t || '_admin', t);
    END IF;
  END LOOP;
END $$;

-- The barista's 86 tab works without a login: it may flip is_sold_out, and only that.
REVOKE UPDATE ON menu_items, modifiers FROM anon;
GRANT UPDATE (is_sold_out) ON menu_items TO anon;
GRANT UPDATE (is_sold_out) ON modifiers TO anon;
CREATE POLICY menu_items_86 ON menu_items FOR UPDATE TO anon USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY modifiers_86  ON modifiers  FOR UPDATE TO anon USING (TRUE) WITH CHECK (TRUE);
-- A signed-in admin on the barista board is 'authenticated', and covered by the admin policy.

-- 7c. Codes, who used them, and stock: admins only. Customers check a code through the
-- server (/api/codes/lookup), which answers about ONE code and never lists them.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'coupons', 'code_uses', 'access_codes', 'inventory_items', 'inventory_log', 'item_ingredients'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      PERFORM _lotg_reset_policies(t);
      EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin())', t || '_admin', t);
    END IF;
  END LOOP;
END $$;

-- 7d. Server-only tables: RLS on, no policies.
ALTER TABLE pending_checkouts ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF to_regclass('public.access_sessions') IS NOT NULL THEN
    PERFORM _lotg_reset_policies('access_sessions');
  END IF;
  IF to_regclass('public.order_sms') IS NOT NULL THEN
    PERFORM _lotg_reset_policies('order_sms');
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

-- Done. Next: STRIPE-SETUP.md, step "Check it worked".
