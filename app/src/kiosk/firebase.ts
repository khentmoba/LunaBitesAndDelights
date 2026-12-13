// Firebase for the kiosk: the lunaexpress web app, App Check through reCAPTCHA Enterprise when
// a site key is built in, callables in us-central1 with a 150 s default deadline
// (outliving the 120 s server timeouts so a slow cold instance never reports
// failure for a write that landed), and Firebase Auth for the staff session.
// Each SDK is loaded lazily on first use so pages only download what they need:
// only the KDS pulls the full Firestore SDK, and staff reports/dashboard never
// load Firestore at all. The kiosk writes orders through `placeOrder`, so it
// never loads a Firestore SDK.
import type { FirebaseApp } from 'firebase/app';
import type { Auth } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import type { Functions } from 'firebase/functions';
import { errorMessageOf, recordRuntimeError } from './runtime-errors.ts';

// Emulator ports: build-time env (astro.config.mjs define) overrides the
// firebase.json defaults for manual runs; the CDP serve-time rewrite
// (tool/parity/emulator_ports.mjs) retargets the default literals for
// ephemeral-port E2E. Read inline at each call site so the numeric literal
// stays adjacent to the host string for that rewrite to match.
const emulators = import.meta.env?.PUBLIC_FIREBASE_EMULATORS === '1';

const config = {
  apiKey: 'AIzaSyBAtF167ua5zEH-xhP2U9dObFWlQz3lF-Y',
  appId: '1:379163254734:web:01c36b90af156f2efa159f',
  messagingSenderId: '379163254734',
  projectId: emulators ? 'demo-lunaexpress' : 'lunaexpress',
  authDomain: 'lunaexpress.firebaseapp.com',
  storageBucket: 'lunaexpress.firebasestorage.app',
  measurementId: 'G-PJYTNGQR09',
};

let appPromise: Promise<FirebaseApp> | null = null;
let authPromise: Promise<Auth> | null = null;
let functionsPromise: Promise<Functions> | null = null;
let dbPromise: Promise<Firestore> | null = null;

function memo<T>(get: () => Promise<T>, reset: () => void): Promise<T> {
  return get().catch((e: unknown) => {
    reset();
    throw e;
  });
}

export function firebaseApp(): Promise<FirebaseApp> {
  appPromise ??= memo(async () => {
    const { initializeApp, getApps } = await import('firebase/app');
    const app = getApps()[0] ?? initializeApp(config);
    if (!emulators) {
      const siteKey = import.meta.env?.PUBLIC_RECAPTCHA_SITE_KEY;
      if (siteKey) {
        try {
          const { initializeAppCheck, ReCaptchaEnterpriseProvider } = await import('firebase/app-check');
          initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(siteKey), isTokenAutoRefreshEnabled: true });
        } catch (e: unknown) {
          // P3-2: fail-open stays (shoppers are never blocked by a broken
          // site key), but leave an ops-visible trace instead of a console
          // warn nobody sees: the staff gate surfaces the persisted trail.
          console.warn('AppCheck activation failed', e);
          recordRuntimeError({
            at: Date.now(),
            kind: 'error',
            page: location.pathname,
            message: `AppCheck activation failed: ${errorMessageOf(e)}`,
            source: '',
          });
        }
      }
    }
    return app;
  }, () => { appPromise = null; });
  return appPromise;
}

export function firebaseAuth(): Promise<Auth> {
  authPromise ??= memo(async () => {
    const [app, authSdk] = await Promise.all([firebaseApp(), import('firebase/auth')]);
    const auth = authSdk.getAuth(app);
    if (emulators) authSdk.connectAuthEmulator(auth, `http://127.0.0.1:${Number(import.meta.env?.LUNA_EMULATOR_AUTH_PORT ?? 9099)}`, { disableWarnings: true });
    return auth;
  }, () => { authPromise = null; });
  return authPromise;
}

export function firebaseFunctions(): Promise<Functions> {
  functionsPromise ??= memo(async () => {
    const [app, fns] = await Promise.all([firebaseApp(), import('firebase/functions')]);
    const functions = fns.getFunctions(app, 'us-central1');
    if (emulators) fns.connectFunctionsEmulator(functions, '127.0.0.1', Number(import.meta.env?.LUNA_EMULATOR_FUNCTIONS_PORT ?? 5001));
    return functions;
  }, () => { functionsPromise = null; });
  return functionsPromise;
}

export function firebaseDb(): Promise<Firestore> {
  dbPromise ??= memo(async () => {
    const [app, fs] = await Promise.all([firebaseApp(), import('firebase/firestore')]);
    const db = fs.getFirestore(app);
    if (emulators) fs.connectFirestoreEmulator(db, '127.0.0.1', Number(import.meta.env?.LUNA_EMULATOR_FIRESTORE_PORT ?? 8080));
    return db;
  }, () => { dbPromise = null; });
  return dbPromise;
}

/**
 * Calls a Cloud Function and returns its data as an object. The default
 * deadline (150 s) deliberately outlives the 120 s server timeouts: a
 * shorter default abandons slow cold-instance writes client-side while the
 * server may still commit, painting failures for operations that landed.
 * Callers that need a tighter bound (receipt poll Refresh feel) pass it.
 */
export async function callFn<T = Record<string, unknown>>(name: string, params: object = {}, timeoutSecs = 150): Promise<T> {
  const [functions, { httpsCallable }] = await Promise.all([firebaseFunctions(), import('firebase/functions')]);
  const result = await httpsCallable(functions, name, { timeout: timeoutSecs * 1000 })(params);
  return result.data as T;
}
