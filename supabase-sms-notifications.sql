-- Migration: "Text me when my order is ready" (Telnyx) — build 2.1
-- Run this in your Supabase SQL Editor (Dashboard > SQL Editor > New Query). Safe to re-run,
-- including on a database that already ran the older version of this file: every change
-- below is "if not exists" / "or replace", and nothing here deletes data.
--
-- Running it does NOT start sending texts. Texting stays off until the server switch
-- (SMS_ENABLED=true plus the Telnyx keys in Netlify) is set AND the shop's own toggle at
-- /admin/settings is ticked — and the carriers won't deliver anything until the 10DLC
-- registration is approved anyway. See SMS-SETUP.md.
--
-- Why a separate table and not orders.customer_phone:
--   `orders` is readable with the public anon key (the barista board, /live and the
--   customer's phone all read it straight from the browser). A phone number written there
--   could be downloaded by anyone who opens dev tools. This table has row level security ON
--   and NO policies, so the anon key can neither read nor write it — only the server (which
--   uses the service role key) can. In build 2.1 the number is written by the same server
--   request that creates the order; there is no browser-facing "save my number" route.
--
-- The number is wiped as soon as the text has been sent, and in any case once the row is a
-- day old. A row with status 'sent' and a NULL phone is the normal end state.

create table if not exists order_sms (
  order_id          uuid primary key references orders(id) on delete cascade,
  phone             text,                                   -- E.164, e.g. +15551234567; NULL once sent
  status            text not null default 'waiting'
                      check (status in ('waiting', 'sending', 'sent', 'failed')),
  consented_at      timestamptz not null default now(),     -- when they typed the number
  sent_at           timestamptz,
  telnyx_message_id text,
  last_error        text,                                   -- phone numbers in it are masked
  created_at        timestamptz not null default now()
);

-- How many times a send has been tried. The server claims a row from 'waiting', or from
-- 'failed' while attempts < 3, bumping this on every claim. Without it a failed row could
-- be re-sent every time anybody nudged the card back to Ready — each one a Telnyx charge.
alter table order_sms add column if not exists attempts int not null default 0;

-- A keyed hash of the number (HMAC-SHA256 with the server's SESSION_SIGNING_KEY). It is what
-- lets the per-number daily cap below remember a phone for a day after the number itself
-- has been deleted. Not reversible without the server's key. Wiped after a day too.
alter table order_sms add column if not exists phone_hash text;

create index if not exists idx_order_sms_status on order_sms(status);
create index if not exists idx_order_sms_phone_hash on order_sms(phone_hash, created_at);
create index if not exists idx_order_sms_created_at on order_sms(created_at);

-- ---------------------------------------------------------------------------------------
-- Per-number daily cap: at most 5 "ready" texts to one phone in 24 hours.
--
-- This is for the person who OWNS the number, not for the shop. Anybody can type anybody's
-- number into the box, so without a cap a stranger placing order after order (free events
-- especially) could have the church text someone over and over. Five is far more than any
-- real person orders in a morning.
--
-- It's a trigger, not just a check in the app, for the same reason the spam-order limit
-- is: two orders arriving at the same moment would both read "4 so far" and both get in.
-- The advisory lock makes the count-then-insert one step per number. The server reads the
-- SMS_NUMBER_CAP error and quietly skips the text; the order itself is never affected.
-- ---------------------------------------------------------------------------------------
create or replace function enforce_sms_number_cap() returns trigger
language plpgsql as $$
declare
  v_recent int;
begin
  if new.phone_hash is null then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext('order_sms_cap:' || new.phone_hash));
  select count(*) into v_recent
    from order_sms
   where phone_hash = new.phone_hash
     and created_at > now() - interval '24 hours';
  if v_recent >= 5 then
    raise exception 'SMS_NUMBER_CAP: this number has had % ready texts in the last day', v_recent;
  end if;
  return new;
end $$;

drop trigger if exists trg_enforce_sms_number_cap on order_sms;
create trigger trg_enforce_sms_number_cap before insert on order_sms
  for each row execute function enforce_sms_number_cap();

alter table order_sms enable row level security;
-- Deliberately no "create policy" here. No policy = no access for the anon key. (If an
-- older copy of the schema ever added one, supabase-secure-payments.sql drops it.)

-- The shop's own on/off switch at /admin/settings -> Text when it's ready. OFF by default
-- now: the box should only appear once somebody has deliberately turned texting on, after
-- the carrier registration is through.
alter table shop_settings add column if not exists sms_enabled boolean not null default false;
alter table shop_settings alter column sms_enabled set default false;

-- If you ran the OLD version of this file, the column was created defaulting to TRUE and
-- your settings row will still say true. That's harmless while the server switch
-- (SMS_ENABLED) is off, but to put the toggle back to off as well, run:
--
--   update shop_settings set sms_enabled = false where id = 1;

NOTIFY pgrst, 'reload schema';
