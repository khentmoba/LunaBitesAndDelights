## Summary

A read-only audit sweep found 14 items. Six are fixed here. Three are production deploys the owner has to run. Five are declined with reasons in the evidence file.

- **B-1** Customers on their own phones lost a half-filled checkout after about 2 minutes 15 seconds of foreground idle. Checkout and map now allow 15 idle minutes.
- **B-2** `placeOrder` charged a customer's per-phone rate budget for requests it then rejected as invalid (missing address, missing pin, malformed idempotency key).
- **B-3** The cart page skipped its live sync when the menu config was empty, leaving a deleted custom item on the slip at the old price.
- **P-3** The payment-exception backlog count re-scanned up to 2,000 docs per report before the index deploy.
- **P-5** Concurrent cold `verifyStaff` calls each paid a Firestore read before any login limiter engaged.
- **R-2** When reporting passed its fallback scan cap, the daily report quietly stopped sending. It now posts a Telegram warning to staff.

Proved by: full local CI (site + functions), the 373-test functions suite, the 314-test site suite, and the emulator e2e (order/staff/fees/nav, 65/65 checks). Browser A/B screenshots for B-3 at 390px are below.

## Evidence

- Local CI gate (`npm run ci -- --job=site,functions`): all 10 executed steps passed.
- Functions unit tests: 373 pass. Site tests: 314 pass.
- Emulator e2e (`npm run e2e`): order, staff, fees, nav all PASS (65/65 nav checks).
- Feature proof: `docs/evidence/fix-bugs-performance-reliability-18.md`.

B-3 before (mocked empty menu config, old guard: ghost line stays, total ₱270):

![b3 before](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/b3-cart-before-fix-390.png?raw=true)

B-3 after (fixed code: line dropped with the out-of-stock snack):

![b3 after](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/b3-cart-after-fix-390.png?raw=true)

B-1 checkout page at 390px (behavior-only change, no layout change):

![b1 checkout 390](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/b1-checkout-390.png?raw=true)

B-1 checkout page at 768px:

![b1 checkout 768](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/b1-checkout-768.png?raw=true)

B-1 checkout page at 1440px:

![b1 checkout 1440](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/b1-checkout-1440.png?raw=true)

## Merge Danger

- **Risk level:** Low
- **Rollback / blast radius:** Touches `app/src/kiosk/inactivity.ts`, `cart.astro`, `checkout.astro`, `map.astro` and four functions files (`place_order`, `verify_staff`, `payment_exceptions`, `daily_report`) plus tests. No `firestore.rules`, index, or secret changes. Rollback is a plain revert. The one behavior to watch: checkout/map idle window is now 15 minutes instead of 2 on personal phones; shared-device pages keep the 2-minute default.
