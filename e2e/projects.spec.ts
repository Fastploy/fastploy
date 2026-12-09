import { appPath, environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { expect, storageStateOf, test } from "./support/fixtures";

test.use({ storageState: storageStateOf("owner") });

const APP_TABS = ["Overview", "Deployments", "Logs", "Variables", "Settings"];
/** The App settings sections of an image App, which has no Build or Previews. */
const SETTINGS_SECTIONS = [
    "Source",
    "Deploy",
    "Scale",
    "Networking",
    "Access",
    "Health check",
    "Storage",
    "Cron jobs",
    "Danger zone",
];

test("Projects list → Project canvas → App panel", async ({ page, seed }) => {
    const { projectName, appName } = seed.acme;
    await page.goto("/projects");
    await page.getByRole("link", { name: `Open ${projectName}` }).click();
    await expect(page.getByRole("heading", { name: `${projectName}, Production`, level: 1 })).toBeVisible();

    await page.getByRole("application").getByRole("button", { name: appName, exact: true }).click();
    const panel = page.getByRole("region", { name: `${appName} settings` });
    await expect(panel.getByRole("heading", { name: appName, level: 2 })).toBeVisible();
    await expect(panel.getByText("nginx:1.29")).toBeVisible();
    await expect(page).toHaveURL(appPath(seed.acme));
});

// One test per tab, opened by its URL: together they took longer than one test may on a busy CI runner.
for (const tab of APP_TABS) {
    test(`the App panel's ${tab} tab loads`, async ({ page, seed }) => {
        await page.goto(appPath({ ...seed.acme, tab: tab.toLowerCase() }));
        const panel = page.getByRole("region", { name: `${seed.acme.appName} settings` });
        await expect(panel.getByRole("heading", { name: seed.acme.appName, level: 2 })).toBeVisible();
        await expect(page.getByRole("tab", { name: tab, exact: true, selected: true })).toBeVisible();
        await expect(page.getByRole("tabpanel", { name: tab })).toBeVisible();
        await expect(page.getByRole("heading", { name: "Something broke on our side" })).toHaveCount(0);
    });
}

test("the App panel's Settings tab shows every section", async ({ page, seed }) => {
    await page.goto(appPath({ ...seed.acme, tab: "settings" }));
    // The section index shows once the panel is wide enough; its left edge widens it.
    const edge = page.getByRole("separator", { name: "Resize panel" });
    await edge.focus();
    for (let step = 0; step < 16; step++) await page.keyboard.press("ArrowLeft");
    const sections = page.getByRole("navigation", { name: "Settings sections" });
    await expect(sections.getByRole("button")).toHaveText(SETTINGS_SECTIONS);
    for (const section of SETTINGS_SECTIONS) {
        const region = page.getByRole("region", { name: section, exact: true });
        await expect(region.getByRole("heading", { name: section, exact: true })).toBeVisible();
    }
});

test("a staged change shows in Review and is discarded", async ({ page, seed, db }) => {
    const { appName, appId } = seed.acme.staging;
    await page.goto(environmentPath(seed.acme.staging));
    await page.getByRole("application").getByRole("button", { name: appName, exact: true }).click();
    const panel = page.getByRole("region", { name: `${appName} settings` });
    await panel.getByRole("tab", { name: "Settings" }).click();
    await panel.getByRole("spinbutton", { name: "Replicas" }).fill("2");
    await expect(panel.getByRole("status").filter({ hasText: "1 unsaved change" })).toBeVisible();
    await panel.getByRole("button", { name: "Save" }).click();

    const bar = page.getByRole("status").filter({ hasText: "1 App to deploy" });
    await expect(bar).toBeVisible();
    await expect.poll(async () => (await db.app.findUniqueOrThrow({ where: { id: appId } })).replicas).toBe(2);

    await bar.getByRole("button", { name: "Review" }).click();
    const review = page.getByRole("dialog", { name: "Deploy changes" });
    await expect(review.getByRole("checkbox", { name: `${appName} Scale` })).toBeChecked();
    const change = review.getByRole("listitem").filter({ hasText: "Replicas" });
    await expect(change).toContainText("1");
    await expect(change).toContainText("2");
    await change.getByRole("button", { name: "Discard Replicas" }).click();
    await expect(page.getByText("Change discarded")).toBeVisible();

    // With nothing left to deploy, the bar and its Review leave, and the App runs its deployed settings again.
    await expect(bar).toHaveCount(0);
    await expect(review).toHaveCount(0);
    expect((await db.app.findUniqueOrThrow({ where: { id: appId } })).replicas).toBe(1);
    await expect(panel.getByRole("spinbutton", { name: "Replicas" })).toHaveValue("1");
});
