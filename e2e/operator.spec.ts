import { expect, storageStateOf, test } from "./support/fixtures";
import { USERS } from "./support/seed/accounts";

test.use({ storageState: storageStateOf("operator") });

test("the operator console's Overview, Organizations, Users and Operations render", async ({ page, seed }) => {
    await page.goto("/operator");
    // Without two-factor sign-in the console is read-only, and says so.
    await expect(page.getByText("Read-only: changes need two-factor authentication.")).toBeVisible();
    // The console reads each Compute's stored status, which follows its Servers' sessions and heartbeats, as each
    // Organization's Overview does. Tests add Compute of their own beside the seeded two.
    await expect(page.getByRole("heading", { name: /^All \d+ Compute connected$/, level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Recent activity" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Platform", exact: true })).toBeVisible();

    // The signed-in platform role, at the end of the top bar.
    await expect(page.getByRole("button", { name: "Platform operator" })).toBeVisible();

    await page
        .getByRole("main")
        .getByRole("link", { name: /^Organizations/ })
        .click();
    await expect(page.getByRole("heading", { name: /^Organizations/, level: 1 })).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(`${seed.acme.name} .*Active`) })).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(`${seed.globex.name} .*Active`) })).toBeVisible();

    await page.goto("/operator/users");
    await expect(page.getByRole("heading", { name: /^Users/, level: 1 })).toBeVisible();
    // Tests sign people up beside the seeded ones, so the list can run past one page; search finds each.
    const search = page.getByPlaceholder("Search users…");
    await search.fill(USERS.operator);
    await expect(
        page.getByRole("row", { name: new RegExp(`${USERS.operator}.* Platform operator .*Active`) }),
    ).toBeVisible();
    await search.fill(USERS.owner);
    await expect(page.getByRole("row", { name: new RegExp(USERS.owner) })).toBeVisible();

    await page.goto("/operator/operations");
    await expect(page.getByRole("heading", { name: /^Operations/, level: 1 })).toBeVisible();
    await expect(
        page.getByRole("row", {
            name: new RegExp(
                `Deployment ${seed.acme.appName} The image couldn't be pulled\\. ${seed.acme.name} .*Failed`,
            ),
        }),
    ).toBeVisible();
});

test.describe("an Organization's Overview", () => {
    test.use({ storageState: storageStateOf("owner") });

    test("says its Compute is connected as the operator console does", async ({ page }) => {
        await page.goto("/");
        const computes = page.getByRole("complementary", { name: "Compute and usage" });
        await expect(computes.getByRole("link", { name: "Primary" })).toBeVisible();
        await expect(computes).not.toContainText("Needs attention");
        await expect(page.getByText(/Compute needs attention/)).toHaveCount(0);
    });
});
