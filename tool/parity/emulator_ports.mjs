// Emulator-backed e2e runs start on ephemeral ports (`with-java21.mjs
// --ephemeral-emulators`) so concurrent worktrees never collide, but the built
// app bakes in the ports `firebase.json` pins. These helpers hand the real
// ports to the static server so the page talks to the emulators this run
// actually started.

/** Ports the current emulator run is listening on, or firebase.json's defaults. */
export function emulatorPorts() {
  return {
    auth: Number(process.env.LUNA_EMULATOR_AUTH_PORT ?? 9099),
    firestore: Number(process.env.LUNA_EMULATOR_FIRESTORE_PORT ?? 8080),
    functions: Number(process.env.LUNA_EMULATOR_FUNCTIONS_PORT ?? 5001),
  };
}

/** Served file types whose emulator endpoints need rewriting. */
export const REWRITTEN_TYPES = new Set(['.html', '.js', '.json', '.webmanifest']);

/** Points every baked-in emulator endpoint at this run's ports. */
export function rewriteEmulatorPorts(text, ports = emulatorPorts()) {
  return text
    .replaceAll('127.0.0.1:9099', `127.0.0.1:${ports.auth}`)
    .replaceAll('127.0.0.1:8080', `127.0.0.1:${ports.firestore}`)
    .replaceAll('127.0.0.1`,5001', `127.0.0.1\`,${ports.functions}`)
    .replaceAll('127.0.0.1`,8080', `127.0.0.1\`,${ports.firestore}`)
    .replaceAll('"127.0.0.1",5001', `"127.0.0.1",${ports.functions}`)
    .replaceAll("'127.0.0.1',5001", `'127.0.0.1',${ports.functions}`)
    .replaceAll('"127.0.0.1",8080', `"127.0.0.1",${ports.firestore}`)
    .replaceAll("'127.0.0.1',8080", `'127.0.0.1',${ports.firestore}`);
}
