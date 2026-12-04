# Local Emulator & Screenshot Builds

- **Emulator-backed builds:** Run `PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build` before emulator-backed parity or screenshot captures (`tool/parity/shoot.mjs`, `tool/parity/order_e2e.mjs`, `tool/parity/staff_e2e.mjs`); otherwise the build targets production Firebase.
- **Static screenshots:** Run `node tool/screenshot.mjs --serve build/app <route> <width> <height> <out.png>` to serve `build/app` on an ephemeral localhost port and capture in headless Chrome.
