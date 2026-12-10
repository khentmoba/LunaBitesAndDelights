// GCash kill switch (audit 2026-12-10): the checkout UI tile is disabled
// pending the owner's enable/retire decision (docs/DEPLOYMENT_STATE.md §8),
// so the server refuses GCash orders and checkout sessions until
// `LUNA_GCASH_ENABLED` is set to "true" in the functions environment. This
// is a plain environment flag, not a secret: flipping it needs no Secret
// Manager access, and unset (or any other value) means disabled. It lives
// outside secrets.ts because the hardening baseline requires every import
// from secrets.ts to be bound via `secrets: [...]`; an unbound env read
// follows the STAFF_PIN_PEPPER pattern instead (unbound until provisioned).

/** True only when the GCash kill switch is explicitly on. */
export function isGcashEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.LUNA_GCASH_ENABLED || '').trim().toLowerCase() === 'true';
}
