import { expect, storageStateOf, test } from "./support/fixtures";

/** Pages on /api/app, which show No access in place instead of redirecting. */
const onTheApi = (path: string) =>
    path.startsWith("/settings/") || path === "/domains" || path === "/backups" || path === "/compute";

test.describe("a Member", () => {
    test.use({ storageState: storageStateOf("member") });

    test("sees the Organization's Projects", async ({ page, seed }) => {
        await page.goto("/projects");
        await expect(page.getByRole("link", { name: `Open ${seed.acme.projectName}` })).toBeVisible();
    });

    test("opens Alerts, which shows only the Alerts of what they may read", async ({ page }) => {
        await page.goto("/alerts");
        await expect(page.getByRole("heading", { name: "Alerts", level: 1 })).toBeVisible();
        await expect(page.getByRole("link", { name: "Notification settings" })).toHaveCount(0);
    });

    // Every page only owners and admins may open, and Backups, which the Member group can't use.
    for (const path of [
        "/settings/general",
        "/settings/team",
        "/settings/integrations",
        "/settings/notifications",
        "/domains",
        "/compute",
        "/backups",
    ]) {
        test(`gets the No access page at ${path}`, async ({ page }) => {
            await page.goto(path);
            // A page on the API shows No access in place, from /me; the others still redirect.
            await expect(page).toHaveURL(onTheApi(path) ? path : "/unauthorized");
            await expect(page.getByRole("heading", { name: "No access" })).toBeVisible();
        });
    }
});

test.describe("someone without a platform role", () => {
    test.use({ storageState: storageStateOf("owner") });

    test("gets the No access page at /operator", async ({ page }) => {
        await page.goto("/operator");
        // The console's frame shows No access in place, from /me, as the converted Settings pages do.
        await expect(page).toHaveURL("/operator");
        await expect(page.getByRole("heading", { name: "No access" })).toBeVisible();
    });
});
