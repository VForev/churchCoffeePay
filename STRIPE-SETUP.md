# Connecting Stripe — build 2.1

This guide connects your Stripe account to the coffee app on Netlify, keeps the keys
safe, and checks that everything works before a real Sunday. Do it in **test mode first**
(no real money moves), then switch to live.

Set aside about an hour. You need logins for **Stripe**, **Netlify** and **Supabase**.

---

## What changed in build 2.1, and why it matters

Before this build, the phone told the server how much to charge, and then the phone
wrote the order into the database itself. Anyone who knew how could pay 50¢ for a
$20 order, or write a "paid" order without paying at all. The public key that let them
do it is in every page.

Now:

- **The server works out every price** from the menu in the database, including events
  and codes. The phone only says which drinks it wants.
- **An order only exists after the card is charged**, for exactly the amount the server
  worked out. A free order (free event, 100% code, write-in) is made straight away with
  no card.
- **If a phone loses signal right after paying**, Stripe tells the server directly
  (the "webhook" in step 5), and the order still appears on the barista board. One
  payment can only ever become one order.
- **The database only lets a signed-in admin change prices, events, codes and
  settings.** Customers can still read the menu, and the barista board still works
  without a login.
- **Card numbers never touch our server or database.** Customers type them into
  Stripe's own box. We only store the brand ("visa") and how they paid ("apple_pay").

---

## The keys, and where each one goes

**The one rule: a secret key never goes anywhere except Netlify's environment variables
(and your own computer's `.env.local`). Never paste it into code, a chat, an email or a
GitHub issue.** If one ever leaks, roll it in Stripe (Developers → API keys → ⋯ → Roll
key) and paste the new one into Netlify.

| Name | What it is | Where you get it | Secret? |
|---|---|---|---|
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | `pk_test_…` or `pk_live_…` | Stripe → Developers → API keys | **No.** It's meant to be public |
| `STRIPE_SECRET_KEY` | `sk_test_…` or `sk_live_…` | Stripe → Developers → API keys → Secret key → Reveal | **Yes** |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` | Made in step 5 below | **Yes** |
| `SUPABASE_SERVICE_ROLE_KEY` | long `eyJ…` | Supabase → Project Settings → API Keys → `service_role` | **Yes.** This one can do anything to the database |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://….supabase.co` | Supabase → Project Settings → API | No |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | long `eyJ…` | Supabase → Project Settings → API Keys → `anon` | No |
| `SESSION_SIGNING_KEY` | any long random string | You make it up (see below) | **Yes** |
| `SHOP_TIMEZONE` | e.g. `America/Chicago` | Your time zone ([list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones)) | No |
| `STAFF_PIN` | 6+ digits, e.g. `482913` | You choose it | **Yes** |

**The publishable and secret key must be the same mode.** Test with test, live with
live. If they don't match, the app switches card payments off and says why, rather
than failing every card.

To make a `SESSION_SIGNING_KEY`, run this on a Mac in Terminal and copy what it prints:

```bash
openssl rand -hex 32
```

You already have `SESSION_SIGNING_KEY` in your `.env.local`, and you can reuse it.
`ACCESS_SECRET` is no longer used, so you can delete it.

### What `SHOP_TIMEZONE` and `STAFF_PIN` do

- **`SHOP_TIMEZONE`**: Netlify's servers run on UTC. Without this, the server has to
  trust the time zone each phone reports when it checks opening hours. Set it.
- **`STAFF_PIN`**: the tablet is allowed to take orders outside opening hours, and it
  isn't held to the spam limit. With a PIN set, the tablet asks for it once and is then
  remembered for 30 days. Without a PIN, any phone that knows the trick can pretend to
  be the tablet. Tell the coffee team the PIN; don't put it on a sticky note on the
  tablet.

---

## Step 1: Put the keys in Netlify

Netlify → your site → **Site configuration → Environment variables → Add a variable**.

For each **secret** one in the table above:

1. Name it exactly as shown (capitals and underscores matter).
2. Tick **Contains secret values**. Netlify then hides the value and never shows it
   back, even to you.
3. **Scopes:** leave **Functions** and **Runtime** on. Builds doesn't need it.
4. **Values for each deploy context.** This is how test and live stay apart:
   - **Production** gets the **live** keys (only once you go live; use test keys until then)
   - **Deploy Previews** and **Branch deploys** get the **test** keys

For the **non-secret** ones (`NEXT_PUBLIC_…`, `SHOP_TIMEZONE`), don't tick the secret
box, and make sure **Builds** is in the scopes. `NEXT_PUBLIC_` values are baked into
the pages when the site is built, so **after you change one, redeploy** (Deploys →
Trigger deploy → Clear cache and deploy site).

`netlify.toml` already tells Netlify's secret scanner that the three `NEXT_PUBLIC_`
values are allowed to appear in the built site.

### And on your own computer

Your `.env.local` (in the project folder, never committed to git) holds the same names
with **test** values, so `npm run dev` works. A template is in `.env.example`.

---

## Step 2: Update the database (Supabase)

1. Supabase → **SQL Editor → New query**.
2. If you haven't before, run **`supabase-codes.sql`** first. The next file checks for
   it and stops if it's missing.
3. Paste and run **`supabase-secure-payments.sql`**. It's safe to run again if you're
   not sure whether it ran.
4. Supabase → **Authentication → Sign In / Providers** → turn **off** "Allow new users to
   sign up". Admin logins are made by hand (Authentication → Users → Add user), never
   by the public.

The migration makes **every login that exists right now an admin**. To add a new admin
later, add them in Authentication → Users, then run this in the SQL Editor with their
email:

```sql
INSERT INTO staff_users (user_id, role)
SELECT id, 'admin' FROM auth.users WHERE email = 'them@example.com'
ON CONFLICT (user_id) DO UPDATE SET role = 'admin';
```

**If an admin page stops saving after this step**, see *I'm logged in but nothing
saves* at the bottom.

---

## Step 3: Deploy build 2.1 as a test site

The work is on the git branch **`build2.1pps`**. Netlify can build any branch at its own
address without touching the real site:

Netlify → Site configuration → **Build & deploy → Branches and deploy contexts** →
Branch deploys → add `build2.1pps`. Push the branch, and it builds at
`https://build2-1pps--<your-site>.netlify.app`. It uses your **Branch deploys** (test)
key values from step 1.

---

## Step 4: Check the keys are working

Open the test site's `/checkout` with a drink in the cart. If something is set up
wrong, the page now **says what**, in words, instead of failing silently, for example
"Card payments aren't set up yet: run supabase-secure-payments.sql". Fix whatever it
names before carrying on.

---

## Step 5: The webhook (Stripe tells the server a payment went through)

Stripe → **Developers → Webhooks → Add endpoint** (in some accounts: *Add destination →
Webhook endpoint*). **Make sure the test-mode switch is on** while you set up the test
one. Test and live webhooks are separate, with separate secrets.

- **Endpoint URL:** `https://<your test site address>/api/webhooks/stripe`
- **Events to send:**
  - `payment_intent.succeeded`: makes the order if the phone didn't
  - `payment_intent.payment_failed`
  - `payment_intent.canceled`
  - `charge.succeeded` and `charge.updated`: Stripe's fee and how they paid, for the dashboard
  - `charge.refunded`: refunds show up on the dashboard

After saving, open the endpoint → **Signing secret → Reveal**. That `whsec_…` value is
`STRIPE_WEBHOOK_SECRET` for that deploy context. Redeploy after adding it.

---

## Step 6: Test it end to end (test mode, no real money)

Stripe's test cards. Use any future expiry date, any 3-digit CVC and any ZIP:

| Card number | What happens |
|---|---|
| `4242 4242 4242 4242` | Payment succeeds |
| `4000 0000 0000 9995` | Declined (insufficient funds) |
| `4000 0025 0000 3155` | Asks for bank verification (a pop-up), then succeeds |

Tick these off on the test site:

- [ ] **Phone order, paid**: order with `4242…`. It appears on `/barista` once,
      and in Stripe → Payments (test) for the same amount the screen showed.
- [ ] **Declined card**: `4000 0000 0000 9995` shows a message, **no order** appears,
      and you can try again with `4242…`.
- [ ] **Verification card**: `4000 0025 0000 3155` pops up a check. Approve it and
      the order appears.
- [ ] **Free event**: `/admin/events` → make an event with **Everything free** →
      Activate. The menu shows Free, checkout asks for no card, and the order appears.
      Deactivate it.
- [ ] **Percent off**: make a **Percent off** event at 50%. The menu shows the menu
      price struck through, and Stripe is charged half.
- [ ] **Custom prices**: set drip coffee free and lattes $2. The menu and the
      charge both match.
- [ ] **A code**: a 100% code places a free order, and a 10% code takes 10% off the charge.
- [ ] **Tablet**: open `/tablet`, enter the `STAFF_PIN`, take a counter order.
- [ ] **Webhook backstop**: in Stripe → Webhooks → your endpoint, recent deliveries show
      **200** responses. (A 500 means an order didn't save. The detail is in Netlify →
      Logs → Functions.)
- [ ] **Refund**: refund one test payment in Stripe. `/admin` shows it under Refunds.
- [ ] **Dashboard**: `/admin` shows Sales, Collected by card, Stripe fees and Net to
      bank. Fees can take a minute to appear.

---

## Step 7: Go live

1. Stripe: make sure the account is fully activated (business details and bank account).
2. Stripe, **live mode**: copy `pk_live_…` and `sk_live_…`. Create the **live** webhook
   (same URL as before but your real domain, same events) and copy its `whsec_…`.
3. Netlify: set those three as the **Production** values. Production also needs
   `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SIGNING_KEY`, `SHOP_TIMEZONE` and `STAFF_PIN`.
4. Merge `build2.1pps` into `main` (or set it as the production branch) and let it deploy.
5. **Do one real $1-ish order with your own card**, check it on `/barista` and in Stripe
   live, then refund it from Stripe.

---

## Events: free, paid, or a sale

`/admin/events`. Only one event runs at a time. Every open menu re-prices within a
second of you switching one on or off.

| Mode | What customers pay |
|---|---|
| **Normal prices** | The menu price. Use it just to tag orders with an event for the reports |
| **Everything free** | $0. No card is asked for |
| **Percent off** | The same % off every drink and add-in |
| **Custom prices** | A price you set per drink and per add-in. Blank means menu price, Free means $0 |

The price a customer sees is always the price the server charges. If you change an event
while someone has checkout open, they're shown the new total and asked to tap again.
They are never charged an amount they didn't see.

---

## When something goes wrong

**"I'm logged in to /admin but nothing saves."** Your login isn't on the admin list.
Run the `INSERT INTO staff_users …` from step 2 with your email. If you can't work it
out before service, `supabase-secure-payments-rollback.sql` re-opens the database the
way it was. Orders still go through the server safely, but run the main file again
afterwards.

**A customer says they paid but there's no order.** Look them up in Stripe → Payments.
If it says Succeeded, the webhook will keep retrying for up to three days and the order
will appear when it works. Netlify → Logs → Functions will say why it hasn't yet. Make
their drink either way; their screen told them to show you.

**Every card fails with "set up wrong".** The test and live keys are mixed, or the
secret key was mistyped. Check the four Stripe values in the deploy context you're using.

**The dashboard shows no fees.** Fees arrive from Stripe through the `charge.updated`
event. Check that the webhook has it ticked.

---

## Not done yet (on purpose)

- **The barista board (`/barista`) has no login.** Anyone with the address can move
  cards, flag issues, 86 drinks and delete orders. They **cannot** change any price,
  total or payment, because the database refuses that from a browser. Requiring a staff
  login there is the next sensible step.
- **Texting customers when their order is ready** (Telnyx) is built but switched **off**
  until carrier registration is approved. See `SMS-SETUP.md`.
