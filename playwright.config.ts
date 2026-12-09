import { defineConfig, devices } from "@playwright/test";

/**
 * The dashboard's smoke suite (e2e/). Global setup starts the production build against a throwaway PostgreSQL
 * and Mailpit; `yarn e2e` builds first. docs/development-environment.md#end-to-end-tests explains the setup.
 */
export default defineConfig({
    testDir: "e2e",
    outputDir: "e2e/.output/test-results",
    globalSetup: "./e2e/global-setup.ts",
    fullyParallel: true,
    // The CI VM is shared with other jobs: with one browser per CPU half there, every page took seconds and the
    // longest flows ran out of time. Two browsers keep the one server under them responsive.
    workers: process.env.CI ? 2 : undefined,
    forbidOnly: Boolean(process.env.CI),
    // A flaky smoke test is a failing one: it is fixed, not retried.
    retries: 0,
    timeout: 30_000,
    expect: { timeout: 10_000 },
    reporter: [["list"], ["html", { outputFolder: "e2e/.output/report", open: "never" }]],
    use: {
        ...devices["Desktop Chrome"],
        locale: "en-US",
        timezoneId: "Europe/Berlin",
        trace: "retain-on-failure",
        screenshot: "only-on-failure",
    },
    projects: [
        { name: "sign-in", testMatch: /auth\.setup\.ts/ },
        { name: "dashboard", dependencies: ["sign-in"], testIgnore: [/auth\.setup\.ts/, /visual\.spec\.ts/] },
        // Screenshots compared with committed baselines, in the pinned image's browser (e2e/support/browser-server.ts).
        // It runs on its own (`yarn e2e:visual`), so no other test changes the data it shows.
        {
            name: "visual",
            dependencies: ["sign-in"],
            testMatch: /visual\.spec\.ts/,
            snapshotPathTemplate: "{testDir}/{testFilePath}-snapshots/{arg}{ext}",
            // An x86-64 browser emulated on an Apple silicon laptop renders a page in seconds, not milliseconds.
            timeout: 60_000,
            use: { timezoneId: "UTC", reducedMotion: "reduce", deviceScaleFactor: 1 },
            expect: {
                timeout: 15_000,
                // Pixelmatch's default threshold (0.2) let a chip radius 1 px larger pass; at 0.015 a few changed
                // corner pixels fail it, and the pinned browser still renders every run identically.
                toHaveScreenshot: { animations: "disabled", caret: "hide", scale: "css", threshold: 0.015 },
            },
        },
    ],
});
