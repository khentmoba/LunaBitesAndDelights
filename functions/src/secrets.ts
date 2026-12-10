import { defineSecret } from 'firebase-functions/params';

// Secrets (NOT params): values stay out of config/logs. Set via:
//   firebase functions:secrets:set TELEGRAM_TOKEN
//   firebase functions:secrets:set TELEGRAM_CHAT_ID
//   firebase functions:secrets:set PAYMONGO_SECRET_KEY
//   firebase functions:secrets:set GOOGLE_MAPS_API_KEY
//   firebase functions:secrets:set STAFF_PIN_PEPPER
export const telegramToken = defineSecret('TELEGRAM_TOKEN');
export const telegramChatIds = defineSecret('TELEGRAM_CHAT_ID');
export const paymongoSecret = defineSecret('PAYMONGO_SECRET_KEY');
export const paymongoWebhookSecret = defineSecret('PAYMONGO_WEBHOOK_SECRET');
export const googleMapsApiKey = defineSecret('GOOGLE_MAPS_API_KEY');
// Staff PIN pepper: declared here so the provisioning change is one
// `firebase functions:secrets:set STAFF_PIN_PEPPER` plus binding it via
// `secrets: [...]` on verifyStaff/updateStaffPin. It is NOT bound yet, and
// must not be bound before provisioning: firebase-tools validates every
// bound secret at deploy time (validateSecretVersions throws on a 404), so
// binding first would fail the hosting-merge functions deploy. The env read
// in verify_staff.ts stays undefined in prod until then and the legacy
// SHA-256 index serves (see docs/DEPLOYMENT_STATE.md §1/§8).
export const staffPinPepper = defineSecret('STAFF_PIN_PEPPER');
