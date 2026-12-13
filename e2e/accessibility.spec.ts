import { appPath, projectPath } from "@/shared/utils/dashboard-paths.utils";
import { expectNoViolations } from "./support/axe";
import { expect, storageStateOf, test } from "./support/fixtures";
import type { SeedData } from "./support/seed";

const pages: { name: string; path: (seed: SeedData) => string; heading: string | RegExp }[] = [
    { name: "Overview", path: () => "/", heading: /App|Projects/ },
    { name: "Projects", path: () => "/projects", heading: "Projects" },
    { name: "Project canvas", path: (seed) => projectPath(seed.acme.projectId), heading: "Storefront, Production" },
    {
        name: "App settings",
        path: (seed) => appPath({ ...seed.acme, tab: "settings" }),
        heading: "Storefront, Production",
    },
    { name: "Deployments", path: () => "/deployments", heading: "Deployments" },
    { name: "Domains", path: () => "/domains", heading: "Domains" },
    { name: "Settings: General", path: () => "/settings/general", heading: "General" },
    { name: "Settings: Team", path: () => "/settings/team", heading: "Team" },
    { name: "Settings: Notifications", path: () => "/settings/notifications", heading: "Notifications" },
    { name: "Settings: Account", path: () => "/settings/account", heading: "Account and security" },
    { name: "Settings: API keys", path: () => "/settings/api-keys", heading: "API keys" },
    { name: "Settings: CLI", path: () => "/settings/cli", heading: "CLI" },
];

test.describe("axe, signed in as the owner", () => {
    test.use({ storageState: storageStateOf("owner") });

    for (const { name, path, heading } of pages) {
        test(name, async ({ page, seed }, testInfo) => {
            await page.goto(path(seed));
            await expect(page.getByRole("heading", { name: heading, level: 1 }).first()).toBeVisible();
            await expectNoViolations(page, testInfo);
        });
    }
});

test.describe("axe, signed in as the operator", () => {
    test.use({ storageState: storageStateOf("operator") });

    test("Platform console", async ({ page }, testInfo) => {
        await page.goto("/operator");
        await expect(page.getByRole("heading", { name: "Recent activity" })).toBeVisible();
        await expectNoViolations(page, testInfo);
    });
});

test("axe: Sign in", async ({ page }, testInfo) => {
    await page.goto("/auth");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expectNoViolations(page, testInfo);
});
