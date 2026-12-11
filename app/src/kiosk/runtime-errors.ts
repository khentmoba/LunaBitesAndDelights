// Runtime error tripwire for the kiosk and staff tablets. Per-screen callable
// failures already surface as snack banners / router load errors, but stray
// promise rejections (boot paths, `void` promises) and runtime errors outside
// those guards used to vanish into the device console — silent degradation on
// the kitchen tablet was undiagnosable after the fact. This only logs, with
// page context; it never changes behavior. If a reporting endpoint is ever
// added, beacon from here.
export function installRuntimeErrorLog(): void {
  const where = () => `${location.pathname}${location.search}`;
  window.addEventListener('unhandledrejection', (e) => {
    console.error(`[luna] unhandled rejection on ${where()}`, e.reason);
  });
  window.addEventListener('error', (e) => {
    console.error(`[luna] runtime error on ${where()}`, e.message, e.filename ? `${e.filename}:${e.lineno}` : '');
  });
}
