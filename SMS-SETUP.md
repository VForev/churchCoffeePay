# Text When Ready — Telnyx SMS Setup & Status

**Last updated:** 23 Dec 2026 (build 2.1)
**Status:** The code is finished and ships **switched off**. Nothing can be texted until
the carriers approve the church's registration *and* someone deliberately flips the
switch described below.

---

## The short version

Three switches, and **all three** have to be on before a customer sees the phone box or
gets a text:

| # | Switch | Where | Who flips it |
|---|---|---|---|
| 1 | **Carrier registration approved** (10DLC or toll-free) | Telnyx portal | Telnyx / the carriers, after we apply |
| 2 | **The website's switch:** `SMS_ENABLED=true`, plus the Telnyx keys | Netlify → Environment variables | Whoever manages Netlify |
| 3 | **The shop's own toggle:** *Offer "Text me when it's ready"* | `/admin/settings` → **Text when it's ready** | Any admin, any morning |

Switch 2 is the safety catch. The Telnyx keys can sit in Netlify for weeks while the
registration is pending, and nothing happens: the website won't try to send a single text
until `SMS_ENABLED` says exactly `true`. Switch 3 is the everyday one — turn it off on a
morning you don't want to offer texts, and the barista calls names as usual.

---

## Where things stand

| Item | Status |
|---|---|
| Code (checkout, tablet, barista, server) | ✅ Done, builds, tests pass (`npm run test:sms`) |
| `TELNYX_API_KEY` / `TELNYX_FROM_NUMBER` / `TELNYX_MESSAGING_PROFILE_ID` in `.env.local` | ✅ Set; profile **"LOTG Coffee"**, number is a local (10DLC) number |
| Database migration `supabase-sms-notifications.sql` | ⚠️ An **older** version was run. **Run it again** for build 2.1 (safe — see step 1) |
| Telnyx account level | ❌ **Too low.** 10DLC registration is blocked: *"This feature is not permitted at this account level"* |
| Carrier registration (10DLC or toll-free) | ❌ **Not done.** Until it is, US carriers block the texts |
| Keys + `SMS_ENABLED` in **Netlify** | ❌ Not set — and `SMS_ENABLED` should stay unset until registration is approved |
| Site deployed with the `/text-messages` page | ❓ Not confirmed (registration needs the live URL) |

---

## What changed in build 2.1 (and why)

- **The phone number now travels with the order.** The customer types it into the box,
  and it goes to the server *together with the order*. The server creates the order and
  saves the number in the same step. There used to be a separate "save my number" address
  (`/api/sms/subscribe`) that would attach **any** number to **any** order — and every
  order's id is visible on the lobby TV, so anyone could have pointed the church's texts at
  any phone. That address is **gone**. Please don't bring it back.
- **A switch on the website (`SMS_ENABLED`)**, so the keys being in Netlify doesn't mean
  texts go out.
- **The shop toggle is now off by default.** On a database that already ran the old
  migration it may still say *on* — harmless while `SMS_ENABLED` is off; untick it at
  `/admin/settings` if you like.
- **At most 5 texts to one phone number in 24 hours.** Anyone can type anyone's number
  into the box. Without a limit, a stranger placing order after order (a free event makes
  that easy) could have the church text someone over and over. Five is far more than a
  real person orders in a morning. Past it, the order goes through normally and simply
  isn't texted. The limit is enforced by the database itself, so two orders at the same
  instant can't both sneak in.
- **A failed text is tried at most 3 times** (each time the card is marked Ready again),
  then the number is dropped. Each try costs money.
- **No number is kept longer than a day**, whatever happened — sent, failed, order
  cancelled, order never marked Ready. That's what `/text-messages` promises.
- **Full phone numbers never appear in logs or on the barista screen** — only the last two
  digits (`+*********09`). Telnyx sometimes quotes the number back in its error messages;
  those are masked too.

---

## What's left to do (pick up here)

### 1. Run the migration again
Supabase → **SQL Editor** → New query → paste all of `supabase-sms-notifications.sql` →
**Run**. It is safe on a database that already ran the old version: it only adds what's
missing (the try counter, the per-number limit, the new default) and deletes nothing.

### 2. Upgrade the Telnyx account
Telnyx Portal → **Account → Verifications** → complete the business-level verification
(business details, payment method). This is what unlocks 10DLC registration.

### 3. Deploy the site so `/text-messages` is live
The carriers check the terms page before approving anything. It ships with every build
and needs no switches — it's just a page. Confirm `https://<your-live-domain>/text-messages`
opens.

### 4. Register the number with the carriers (required for US texting)

The current number is a **local (10DLC)** number, so register it through **Messaging → 10DLC**:

**a. Brand**
- Legal name: Light of the Gospel Church
- Entity type: **Non-profit**
- **EIN** (the church's federal tax ID). Required.
- Address, website (`https://www.lotgchurch.com/`), contact person and email

**b. Campaign**
- Use case: **Customer Care** or **Account Notification**
- Description: *"One-time transactional text telling a coffee-bar customer their order is ready
  for pickup. One message per order. No marketing."*
- Sample message (copy exactly):
  `LOTG Coffee: Hi Sarah K, your order is ready at the coffee bar! Reply STOP to opt out.`
- Opt-in description: *"On the order page (or at the counter), the customer types their mobile
  number into an optional box labelled 'Text me when it's ready'. Text next to the box states
  the sender, one message per order, msg & data rates may apply, STOP/HELP, and links to our
  text message terms. Leaving it blank means no text."*
- Opt-in / terms URL: `https://<your-live-domain>/text-messages`. **Must be the deployed site.**
  If asked for a screenshot of the phone box, take it from a deploy preview with
  `SMS_ENABLED=true` (step 6) — the live site won't show the box yet.
- Message volume: low (e.g. under 1,000/month)
- Opt-out keywords: STOP. Help keywords: HELP.

**c. Attach the number to the campaign** once it's approved.

Approval usually takes a few days, sometimes up to ~2 weeks. Small brand/campaign fees apply.

**Alternative: a toll-free number instead.** Buy a toll-free number in Telnyx, attach it to
the "LOTG Coffee" messaging profile, and submit **Messaging → Toll-Free Verification** with
the same information as above (the EIN is required here too). There's no monthly campaign
fee. If you switch, change `TELNYX_FROM_NUMBER` to the new number (format `+18885551234`).

### 5. Set up STOP / HELP replies
In the "LOTG Coffee" messaging profile settings, confirm STOP opt-outs are handled
automatically, and set a HELP auto-reply such as:
`LOTG Coffee order alerts. Questions? Ask at the coffee bar. Reply STOP to opt out.`

(The website never receives replies. STOP and HELP are handled entirely by Telnyx.)

### 6. Add the keys to Netlify (still switched off)
Netlify → **Site configuration → Environment variables → Add a variable**, one at a time:

| Key | Value | "Contains secret values" | Scopes |
|---|---|---|---|
| `TELNYX_API_KEY` | `KEY…` from Telnyx → Auth / API Keys | ✅ **Yes** | **Functions** (Runtime) |
| `TELNYX_FROM_NUMBER` | `+1XXXXXXXXXX` | ✅ Yes | Functions |
| `TELNYX_MESSAGING_PROFILE_ID` | the "LOTG Coffee" profile id | ✅ Yes | Functions |
| `SMS_ENABLED` | **leave it out for now** — previews get it in step 7, production in step 8 | No (it's just `true`) | Functions |

Why these settings:
- **Secret** means Netlify hides the value once it's saved, so it can't be read back off
  the dashboard or turn up in a build log. The API key can spend the church's money.
- **Functions scope** is the one that matters: these are read by the server *each time an
  order goes Ready*, not when the site is built. A variable scoped only to *Builds* is
  invisible to the code that sends texts, and texting just quietly stays off.
- **Never** put a `NEXT_PUBLIC_` in front of any of these names. That prefix publishes the
  value to every customer's browser.
- `SESSION_SIGNING_KEY` should already be there (the site uses it for other things). The
  per-number limit uses it too, so phone numbers can't be worked out from what's stored.

After changing any environment variable, **redeploy** (Deploys → Trigger deploy) — a
running site keeps the values it started with.

### 7. Test on a deploy preview (before going live for everyone)
Netlify lets one variable have a different value per *deploy context*. Use that to switch
texting on for a preview only:

1. Edit `SMS_ENABLED` → **Use different values for each deploy context** → set
   **Deploy Previews** to `true`, leave **Production** empty
2. Open a pull request (or push a branch with previews enabled) and open its preview URL
3. In `/admin/settings` → **Text when it's ready**, tick the box and save. This toggle
   lives in the shared database, but production still hides the box because *its*
   `SMS_ENABLED` is off
4. On your own phone, open the **preview's** menu, add a drink, type your mobile number in
   **📱 Text me when it's ready**, and place the order
5. On the **preview's** `/barista`: **Start Making** → **Mark Ready**
6. The text should arrive within a few seconds

Before the carriers have approved the registration, step 6 won't deliver — the barista
board will instead show **"Couldn't text <name> — call their name."** followed by Telnyx's
own reason. That still proves every part on our side works.

### 8. Go-live checklist (after 10DLC approval)
- [ ] Telnyx shows the campaign **approved** and the number **attached** to it
- [ ] `supabase-sms-notifications.sql` has been re-run (step 1)
- [ ] `/text-messages` is live on the production domain
- [ ] STOP/HELP set up on the messaging profile (step 5)
- [ ] Telnyx account has a balance (texts are prepaid)
- [ ] The three `TELNYX_*` variables are in Netlify, secret, Functions scope
- [ ] A deploy-preview test (step 7) delivered a real text to your phone
- [ ] Set `SMS_ENABLED` = `true` for **Production** (exactly `true`, lower case), then
      **Trigger deploy**
- [ ] `/admin/settings` → **Text when it's ready** is ticked and saved
- [ ] Place one real order on the live site with your own number and mark it Ready
- [ ] Tell the baristas: if the board says *"Couldn't text … call their name"*, just call it

**To switch texting off again in a hurry:** untick the box at `/admin/settings` (instant,
no redeploy). To switch it off for good, delete `SMS_ENABLED` in Netlify and redeploy.

---

## How it works

**Customer side.** `/checkout` and `/tablet` show an optional phone box, **📱 Text me when it's
ready**, only when all three switches are on. Typing a number is the opt-in; blank means no
text. A badly typed number is caught **before** the card is charged. The number is sent
along with the order, and the server saves it after it has created the order.

**Barista side.** When a card goes **Making → Ready**, the board asks the server to send the
text. The customer gets:

> LOTG Coffee: Hi Sarah K, your order is ready at the coffee bar! Reply STOP to opt out.

**Guarantees built in:**
- **One text per order, ever.** Several barista screens, back-and-forth taps, or undoing a
  pickup can't text twice. The server claims the order before sending.
- **Only the customer's own number, for their own order.** Numbers only ever get saved by
  the server that created the order; nothing a browser sends can choose who gets texted.
- **At most 5 texts to one number a day**, however many orders name it.
- **Phone numbers are private.** They are not stored on the `orders` table, which is
  readable by anyone with the site's public key. They live in `order_sms`, which only the
  server can read. Each number is **deleted as soon as its text is sent**, and **after a
  day** in every other case.
- **Texting can never break an order.** Saving the number and sending the text are both
  best-effort. If either fails, the order still goes through.
- **A failed text is retried** the next time that order is marked Ready, up to 3 tries.
- US and Canada numbers only. Messages are plain text (no emoji) so each one costs a single SMS
  segment, and the name in it is cut to 40 plain letters.

```
checkout / tablet ──(order + phone)──▶ server creates the order ──▶ saves number in order_sms
barista Making → Ready ─────────────▶ POST /api/sms/order-ready {orderId} ──▶ Telnyx → customer
```

---

## Files

| File | What it is |
|---|---|
| `supabase-sms-notifications.sql` | Migration: the locked `order_sms` table, the 3-try counter, the per-number limit |
| `src/lib/sms.ts` | Phone number parsing, the message text, masking, browser-side calls |
| `src/lib/sms.test.ts` | Tests (`npm run test:sms`) |
| `src/lib/server/sms.ts` | `smsLive()` (the switch), `attachReadyText()` (save the number), `sendReadyText()` |
| `src/lib/telnyx.ts` | Sends the SMS via Telnyx's API (server only) |
| `src/app/api/sms/route.ts` | `GET /api/sms`: is texting switched on at the website? |
| `src/app/api/sms/order-ready/route.ts` | Sends the "ready" text, once |
| `src/components/ReadyTextOptIn.tsx` | The phone box and its legal small print (used on checkout and tablet) |
| `src/app/text-messages/page.tsx` | Public SMS terms & privacy page, the opt-in link carriers require |
| `src/app/barista/page.tsx` | `textIfReady()` sends on Making → Ready |
| `src/app/admin/settings/page.tsx` | The shop's **Text when it's ready** toggle |

---

## Rules: don't break these

- **Never make the phone box required**, and never pre-fill or auto-opt people in. Carriers
  will reject or suspend the number.
- **If you change the wording next to the box, change `/text-messages` to match** (and vice
  versa). Carriers compare the form, the terms page and the registration.
- **Keep the message plain ASCII.** One emoji or curly apostrophe can double the cost per
  text.
- **Never store phone numbers on `orders`.** Anyone can read that table.
- **Never add a browser-facing route that saves a number against an order id.** That was
  the hole build 2.1 closed.
- **Never log a full phone number.** Use `maskPhone()` / `redactPhones()` from `src/lib/sms.ts`.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| Phone box doesn't appear | Check all three switches: `SMS_ENABLED` is exactly `true` **and** the Telnyx keys are set (Functions scope) and the site was redeployed since; **and** the toggle at `/admin/settings` is ticked. Locally: restart `npm run dev` after editing `.env.local` |
| Barista sees "Couldn't text … call their name" | Read the reason after it. Most likely the number isn't registered yet (10DLC / toll-free), or the Telnyx balance is empty |
| "… gave up after 3 tries" | That order's number has been dropped. Call the name |
| One customer never gets texts | They replied STOP (Telnyx blocks the number until they text START), or that number has had 5 texts today |
| Numbers not saving (server log: "run supabase-sms-notifications.sql") | Run that file in the Supabase SQL editor — the build 2.1 version |
| Texts stopped after working | Check the Telnyx balance and the number/campaign status in the portal |

---

## Side notes / later ideas

- **Twilio is unused.** The `twilio` npm package and the `TWILIO_*` lines in `.env.local`
  were never wired up. They can be removed.
- **Write-in orders** (`CustomOrderBox`) don't offer the phone box yet. Easy to add.
- The confirmation screen could say "We'll text you when it's ready." Not done yet.
- **Known gap:** the barista board still moves orders with the public key, so someone
  could mark an order Ready early and set off its one text. That can only text the
  customer's own number, once, so it is a nuisance rather than a way to text strangers.
  Moving status changes behind the server would close it.

## Reference links
- Telnyx messaging docs: https://developers.telnyx.com/docs/messaging
- Choosing a sender type (10DLC vs toll-free): https://developers.telnyx.com/docs/messaging/getting-started/choosing-your-sender-type
- Toll-free verification: https://developers.telnyx.com/docs/messaging/toll-free-verification
- 10DLC opt-in form rules: https://support.telnyx.com/en/articles/10684260-10dlc-opt-in-form
- What is 10DLC: https://telnyx.com/resources/what-is-10dlc
- Netlify environment variables: https://docs.netlify.com/environment-variables/overview/
