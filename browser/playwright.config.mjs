import { defineConfig } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// macOS 27 refuses Firefox its Application Support folder unless the app that started the run
// has been granted access, and Firefox then exits with "Could not find profile folder". On macOS
// it gets a home folder of its own; the profile Playwright gives it is unchanged. Firefox marks
// the Downloads and Library folders it creates there undeletable, so the home is a fixed folder
// beside Playwright's browser cache, never one a build's temporary directory would remove.
const firefoxHome = join(homedir(), "Library", "Caches", "playwright-firefox-home");
if (process.platform === "darwin") mkdirSync(firefoxHome, { recursive: true });
const firefoxLaunch = process.platform === "darwin"
  ? { env: { ...process.env, CFFIXED_USER_HOME: firefoxHome } }
  : {};

/** The variables that stage an editor from a standalone bundle of the developer's choosing. */
const BUNDLE_OVERRIDES = ["CEDAR_CED_BUNDLE", "CEDAR_CEE_BUNDLE", "CEDAR_CEVCD_BUNDLE"];

/**
 * Whether to run `shared-editors.spec.mjs`, which tests the one shared script staging combines the three
 * editors into. Staging serves standalone scripts instead when a bundle override names one, when an
 * installed package lacks its integration manifest, or when the design tokens publish no fonts. Only an
 * override is a choice, so only an override leaves the spec out, and the run says so. Any other
 * standalone staging runs the spec, whose first test names the editors staging left standalone.
 * CEDAR_REQUIRE_SHARED_EDITORS runs it in every case.
 */
function sharedEditorsRun() {
  if (process.env.CEDAR_REQUIRE_SHARED_EDITORS === "1") return true;
  const overrides = BUNDLE_OVERRIDES.filter((name) => process.env[name]);
  if (!overrides.length) return true;
  // Workers load this file too; the main process alone reports the choice.
  if (!process.env.TEST_WORKER_INDEX)
    console.log(`shared-editors.spec.mjs is left out: ${overrides.join(", ")} stages a standalone bundle.`);
  return false;
}

export default defineConfig({
  reporter: [[process.env.CI ? "line" : "list"], ["json", { outputFile: `test-reports/cedar-playwright-${process.pid}.json` }]],
  workers: process.env.CEDAR_TEST_WORKERS
    ? Number(process.env.CEDAR_TEST_WORKERS)
    : undefined,
  testDir: "./tests",
  testIgnore: sharedEditorsRun() ? [] : ["**/shared-editors.spec.mjs"],
  // Every functional/accessibility spec runs in all engines by default.
  projects: [
    { name: "", use: { browserName: "chromium" } },
    ...["firefox", "webkit"].map((browserName) => ({
      name: browserName,
      use: { browserName, ...(browserName === "firefox" ? { launchOptions: firefoxLaunch } : {}) },
    })),
  ],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // A retry must not hide an unreliable case.
  retries: 0,
  // Every case runs, in CI too, so one run shows everything that is broken.
  maxFailures: 0,
  use: {
    browserName: "chromium",
    trace: process.env.CEDAR_TEST_TRACE === "on" ? "retain-on-failure" : "off",
    screenshot: process.env.CI ? "only-on-failure" : "off",
  },
});
