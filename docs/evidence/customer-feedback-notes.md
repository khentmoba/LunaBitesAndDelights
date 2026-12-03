# Evidence — Customer Feedback Notes (`submitFeedback`, `/kiosk/receipt/`, Storefront Footer, `/staff/notes/`)

## Summary
- Added a non-intrusive customer feedback flow styled as a perforated butter-yellow Pink Order Pad note slip:
  - Storefront (`/` and `/menu/`): subtle `Leave a note` link in `.foot__links` opening a native `<dialog>` note sheet (inlined in existing `<style>` and `<script>` blocks to preserve 1-RTT storefront first paint and Bricolage font kerning parity).
  - Kiosk receipt (`/kiosk/receipt/`): compact perforated tear-off stub below `ORDER AGAIN` that expands inline and auto-attaches the customer's `orderNumber`.
  - Backend (`functions/src/feedback/notes.ts`):
    - `submitFeedback`: public `onCall` with per-IP fixed-window rate limiting (`rate_limits`, 5 notes / 10 min), hidden `website` honeypot, Admin SDK write to `customer_feedback` (no `firestore.rules` changes), and best-effort plain-text Telegram notification via `getBot().sendMessage`.
    - `getCustomerFeedback`: staff-authenticated (`requireStaff`) listing ordered by `createdAt desc` with Open/Done/Total counts.
    - `updateFeedbackStatus`: staff-authenticated transactional toggle between `open` and `done`.
  - Staff console (`/staff/notes/`): dedicated Customer Notes page linked from `/staff/dashboard/` and the staff control console, with Open / Done / All filter tabs and one-tap Mark Done / Reopen.

## Verification
- **Backend unit tests:** `functions/test/feedback_notes.test.js` (8/8 passing) — covers category/length validation, honeypot filtering, plain-text Telegram formatting, limit clamping, chat ID parsing, Firestore document normalization, missing-index error detection, and paged fallback scanning.
- **Composite index rollout safety:** `getCustomerFeedback` uses the `(status, createdAt desc)` composite index declared in `firestore.indexes.json` when available, and gracefully falls back to a bounded single-field `createdAt desc` scan on Firestore `FAILED_PRECONDITION` (missing index) so `/staff/notes/` works immediately upon merge before `firebase deploy --only firestore:indexes` is run.
- **Frontend tests:** `test/site/feedback.test.mjs` — covers storefront `/` and `/menu/` footer trigger, `<dialog>` opening, chip selection, short-message validation, `submitFeedback` POST payload, confirmation state, `/staff/notes/` strict CSP compliance, `renderNoteCard` HTML escaping, `formatNoteTime`, and `mountNotes` listener cleanup + server counts.
- **Full CI:** `npm run ci` (`functions` build/lint/unit/audit, `rules` emulator tests, `site` astro check/eslint/build/tests including kerning parity and CSP checks).

## End-to-End Backend Capture (Firestore Emulator)
Executed compiled `submitFeedback`, `getCustomerFeedback`, and `updateFeedbackStatus` against the local Firestore emulator (`demo-lunaexpress`) with a captured Telegram transport stub:

```json
{
  "submitRes": {
    "success": true,
    "id": "sQZhvccNLqhCDlfmK8pl",
    "telegramSent": true
  },
  "persisted": {
    "category": "menu",
    "message": "Unta naay Mango Graham Shake sa coolers section!",
    "contact": "Ana Reyes",
    "page": "/kiosk/receipt",
    "orderNumber": "ORD-2048",
    "viewport": "390x844",
    "status": "open",
    "createdAtIso": "2026-12-03T05:01:40.786Z",
    "resolvedAt": null,
    "resolvedAtIso": null,
    "resolvedBy": null,
    "createdAt": "2026-12-03T05:01:40.789Z",
    "telegramSent": true
  },
  "telegramCapture": [
    {
      "chatId": "123456",
      "text": "NEW CUSTOMER NOTE · Menu wish\n\nUnta naay Mango Graham Shake sa coolers section!\n\nFrom: Ana Reyes\nPage: /kiosk/receipt\nOrder: ORD-2048\nScreen: 390x844"
    }
  ],
  "listOpenCounts": { "open": 1, "done": 0, "total": 1 },
  "listOpenFirstId": "sQZhvccNLqhCDlfmK8pl",
  "updateRes": { "success": true, "noteId": "sQZhvccNLqhCDlfmK8pl", "status": "done" },
  "listDoneCounts": { "open": 0, "done": 1, "total": 1 }
}
```

## Visual Proof (`evidence @ 4e0608b`)
![storefront-note-desktop.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/storefront-note-desktop.png?raw=true)
![storefront-note-mobile.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/storefront-note-mobile.png?raw=true)
![receipt-stub-mobile.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/receipt-stub-mobile.png?raw=true)
![staff-notes-desktop.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/staff-notes-desktop.png?raw=true)
