// One-time backfill: stamps `status: 'OPEN'` on paymentExceptions rows that
// lack a status (written by the recordPaymentException read-failure path).
// Readers already treat a missing status as OPEN, but the
// `status == 'OPEN'` count aggregate cannot see those rows, which forced
// countOpenPaymentExceptions to scan up to 2,000 docs on every report.
// Run once after deploy, then verify via a dry run reporting
// `missingStatusFound: 0` before retiring the count's fallback scan:
//
//   cd functions && npm run build
//   node scripts/backfill-payment-exception-status.js           # dry run
//   node scripts/backfill-payment-exception-status.js --apply   # stamps OPEN
//
// Auth: GOOGLE_APPLICATION_CREDENTIALS (service account) or gcloud ADC.
// Idempotent and RESOLVED-safe: rows already carrying a status are skipped.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { backfillMissingOpenStatus } = require('../lib/payments/payment_exceptions');

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  if (!getApps().length) initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'lunaexpress' });
  backfillMissingOpenStatus(getFirestore(), { apply })
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(e.message || e);
      process.exit(1);
    });
}

module.exports = { backfillMissingOpenStatus };
