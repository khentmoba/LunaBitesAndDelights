// Emulator-backed e2e runs start on ephemeral ports (`with-java21.mjs
// --ephemeral-emulators`) so concurrent worktrees never collide, but the built
// app bakes in the ports `firebase.json` pins. These helpers hand the real
// ports to the static server so the page talks to the emulators this run
// actually started.

/** Ports the current emulator run is listening on, or firebase.json's defaults. */
function emulatorPorts() {
  return {
    auth: Number(process.env.LUNA_EMULATOR_AUTH_PORT ?? 9099),
    firestore: Number(process.env.LUNA_EMULATOR_FIRESTORE_PORT ?? 8080),
    functions: Number(process.env.LUNA_EMULATOR_FUNCTIONS_PORT ?? 5001),
  };
}

/** Served file types whose emulator endpoints need rewriting. */
export const REWRITTEN_TYPES = new Set(['.html', '.js', '.json', '.webmanifest']);

/** Baked-in default port -> the port this run actually uses. */
const DEFAULT_PORTS = { 9099: 'auth', 8080: 'firestore', 5001: 'functions' };

/**
 * Points every baked-in emulator endpoint at this run's ports. One regex
 * pass with a callback, so a rewritten port can never be rewritten again
 * (chained replaceAll calls could, when one run's port equals another
 * service's baked-in default). Covers URL strings (`127.0.0.1:5001`) as
 * well as SDK connect calls (`'127.0.0.1',5001`, `"127.0.0.1",8080`,
 * `` `127.0.0.1`,5001 ``).
 */
export function rewriteEmulatorPorts(text, ports = emulatorPorts()) {
  return text.replace(
    /(127\.0\.0\.1)(:|[`'"],)(9099|8080|5001)/g,
    (_match, host, separator, bakedPort) => `${host}${separator}${ports[DEFAULT_PORTS[bakedPort]]}`,
  );
}
