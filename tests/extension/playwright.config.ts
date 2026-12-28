import { defineConfig } from "@playwright/test";

// Loads the built extension in a real browser, with the real native host and a
// stand-in for the app. Run `npm run test:extension`, after `cargo build`.
export default defineConfig({
  testDir: ".",
  workers: 1,
  timeout: 60_000,
});
