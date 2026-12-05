# Local Emulator & Screenshot Builds

- **Emulator-backed builds:** Run `PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build` before emulator-backed parity or screenshot captures (`tool/parity/shoot.mjs`, `tool/parity/order_e2e.mjs`, `tool/parity/staff_e2e.mjs`, `tool/parity/fees_e2e.mjs`); otherwise the build targets production Firebase.
- **Emulator ports:** `npm run e2e:staff`, `e2e:order` and `e2e:fees` start the emulators on ephemeral ports via `tool/with-java21.mjs --ephemeral-emulators`, which exports `LUNA_EMULATOR_*_PORT`. Each parity script's static server rewrites the built app's baked-in ports with those (`tool/parity/emulator_ports.mjs`), so a run never collides with another worktree or a process already holding 8080.
- **Manual runs:** The commands in each parity script's header start the emulators on `firebase.json`'s pinned ports instead; they only work when 5001, 8080 and 9099 are free.
- **Static screenshots:** Run `node tool/screenshot.mjs --serve build/app <route> <width> <height> <out.png>` to serve `build/app` on an ephemeral localhost port and capture in headless Chrome.
