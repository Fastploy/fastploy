import { expectNoViolations } from "./support/axe";
import { expect, storageStateOf, test } from "./support/fixtures";

test.use({ storageState: storageStateOf("owner") });

test("a failed Deployment opens on its own page from the Deployments list, with why, its steps, log and details", async ({
    page,
    seed,
}, testInfo) => {
    await page.goto("/deployments");
    const failed = page.getByRole("tabpanel", { name: "History" }).getByRole("listitem").filter({ hasText: "Failed" });
    await failed.first().getByRole("link", { name: "Logs" }).click();
    await expect(page).toHaveURL(/\/deployments\/[0-9a-f-]{36}$/);

    await expect(page.getByRole("heading", { name: "nginx:1.29", level: 1 })).toBeVisible();
    await expect(page.getByText("Failed in Deploy")).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "The image couldn't be pulled" })).toContainText(
        "still serving the previous Deployment",
    );
    // An image App builds nothing: its steps are Queued, Deploy and Live.
    const steps = page.getByRole("list", { name: "Steps" }).getByRole("listitem");
    await expect(steps).toHaveText([/Queued/, /Deploy\s*Failed/, /Live\s*Not run/]);
    await expect(page.getByRole("log", { name: "Deploy log" })).toBeVisible();
    await page.getByRole("searchbox", { name: "Search the log" }).fill("no such line");
    await expect(page.getByRole("log", { name: "Deploy log" })).toContainText("No lines match “no such line”");

    const details = page.getByRole("complementary", { name: "Details" });
    await expect(details.getByRole("link", { name: `${seed.acme.projectName} · Production` })).toBeVisible();
    await expectNoViolations(page, testInfo);

    // What still serves is a Deployment of its own, one link away.
    await page.getByRole("link", { name: "View previous" }).click();
    await expect(page.getByText("Failed in Deploy")).toBeHidden();
    await expect(page.getByRole("complementary", { name: "Details" }).getByText("Replaced")).toBeVisible();
});
