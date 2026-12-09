import { expect, storageStateOf, test } from "./support/fixtures";
import { USERS } from "./support/seed/accounts";

test.use({ storageState: storageStateOf("owner") });

test("Deployments lists the seeded Deployments by day, with their statuses and why one failed", async ({
    page,
    seed,
}) => {
    // Started times read relative to now; frozen at the seed, the hours are exact.
    await page.clock.setFixedTime(new Date(seed.seededAt));
    await page.goto("/deployments");
    await expect(page.getByRole("heading", { name: "Deployments", level: 1 })).toBeVisible();
    await expect(page.getByRole("tab", { name: "History", selected: true })).toBeVisible();
    const { appName, projectName, staging } = seed.acme;
    const expected = [
        [appName, projectName, "Deployed", "1 hour ago"],
        [staging.appName, staging.projectName, "Deployed", "1 hour ago"],
        [appName, projectName, "Cancelled", "2 hours ago"],
        [appName, projectName, "Failed", "3 hours ago"],
        [appName, projectName, "Replaced", "4 hours ago"],
    ];
    const rows = page.getByRole("region", { name: "Today" }).getByRole("listitem");
    await expect(rows).toHaveCount(expected.length);
    const rowOf = (parts: string[]) =>
        parts.reduce((matching, part) => matching.filter({ hasText: part }), rows.filter({ hasText: USERS.owner }));
    for (const parts of expected) await expect(rowOf(parts)).toHaveCount(1);
    const failed = rowOf(["Failed"]);
    await expect(failed).toContainText("The image couldn't be pulled.");
    await expect(failed.getByRole("link", { name: "Logs" })).toBeVisible();

    await page.getByRole("radio", { name: "Failed" }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("The image couldn't be pulled.");
});

test("Domains lists the Organization's Domains, and one whose Cloudflare connection is refused needs attention", async ({
    page,
    seed,
}) => {
    await page.goto("/domains");
    await expect(page.getByRole("heading", { name: "Domains", level: 1 })).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(`^${seed.acme.domainName} .* Primary`) })).toBeVisible();
    await expect(
        page.getByRole("row", {
            name: new RegExp(`${seed.acme.refusedDomainName} Needs attention Connect Cloudflare again`),
        }),
    ).toBeVisible();
});
