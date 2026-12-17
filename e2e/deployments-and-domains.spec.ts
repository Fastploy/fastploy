import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { expect, storageStateOf, test } from "./support/fixtures";
import { USERS } from "./support/seed/accounts";
import { createCompute } from "./support/seed/compute";
import { createProjectWithApp } from "./support/seed/projects";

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
        [appName, projectName, "Deployed", "1h"],
        [staging.appName, staging.projectName, "Deployed", "1h"],
        [appName, projectName, "Cancelled", "2h"],
        [appName, projectName, "Failed", "3h"],
        [appName, projectName, "Replaced", "4h"],
    ];
    const rows = page.getByRole("region", { name: "Today" }).getByRole("listitem");
    await expect(rows).toHaveCount(expected.length);
    const rowOf = (parts: string[]) =>
        parts.reduce((matching, part) => matching.filter({ hasText: part }), rows.filter({ hasText: USERS.owner }));
    for (const parts of expected) await expect(rowOf(parts)).toHaveCount(1);
    const failed = rowOf(["Failed"]);
    await expect(failed).toContainText("The image couldn't be pulled.");
    await expect(failed.getByRole("link", { name: "Logs" })).toBeVisible();

    await page.getByRole("combobox", { name: "Status" }).click();
    await page.getByRole("option", { name: "Failed" }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("The image couldn't be pulled.");
});

test("Domains lists the Organization's Domains, and one whose Cloudflare connection is refused needs attention", async ({
    page,
    seed,
}) => {
    await page.goto("/domains");
    await expect(page.getByRole("heading", { name: "Domains", level: 1 })).toBeVisible();
    // Each Domain is one group in the list, opened by its name; its head names the Compute serving every subdomain.
    const domainGroup = (name: string) =>
        page
            .getByRole("list", { name: "Domains" })
            .getByRole("listitem")
            .filter({ has: page.getByRole("button", { name, exact: true }) });
    await expect(domainGroup(seed.acme.domainName)).toContainText("Primary");
    const refused = domainGroup(seed.acme.refusedDomainName);
    await expect(refused).toContainText("Needs attention");
    await expect(refused.getByRole("link", { name: "Connect Cloudflare again" })).toBeVisible();
});

test("a Domain is added by its name alone and asks only for its certificate record", async ({
    page,
    freshOwner,
    uniqueName,
    db,
}) => {
    const name = `shop-${uniqueName}.example`;
    await page.goto("/domains");
    await page.getByRole("button", { name: "Add domain" }).click();
    const dialog = page.getByRole("dialog", { name: "Add domain" });
    await dialog.getByLabel("Domain").fill(name);
    await dialog.getByRole("button", { name: "Add domain" }).click();
    await expect(dialog).toBeHidden();

    const sheet = page.getByRole("dialog", { name });
    await expect(sheet.getByText(`_acme-challenge.${name}`)).toBeVisible();
    await expect(sheet.getByRole("switch", { name: "Serve every subdomain" })).not.toBeChecked();
    expect(
        await db.domain.findFirstOrThrow({ where: { organizationId: freshOwner.organizationId, name } }),
    ).toMatchObject({ computeId: null, status: "PENDING" });
});

test("Add custom domain on an App adds its Domain and shows the records it needs", async ({
    page,
    freshOwner,
    uniqueName,
    db,
}) => {
    const createdAt = new Date();
    const app = await db.$transaction(async (transaction) => {
        const compute = await createCompute(transaction, freshOwner.organizationId, createdAt);
        return createProjectWithApp(transaction, freshOwner.organizationId, compute.id, {
            projectName: "Storefront",
            appName: "web",
            createdAt,
        });
    });
    const domainName = `shop-${uniqueName}.example`;
    const hostname = `www.${domainName}`;
    await page.goto(appPath({ ...app, tab: "settings" }));
    await page.getByRole("button", { name: "Add custom domain" }).click();
    const dialog = page.getByRole("dialog", { name: "Add custom domain" });
    await dialog.getByLabel("Domain", { exact: true }).fill(hostname);
    await expect(dialog.getByText("Its domain is added to your Domains too.")).toBeVisible();
    await dialog.getByRole("button", { name: "Add custom domain" }).click();

    const setup = dialog.getByRole("region", { name: `Setting up ${hostname}` });
    await expect(setup).toBeVisible();
    await expect(setup.getByText(`_acme-challenge.${domainName}`)).toBeVisible();
    await expect(setup.getByText(hostname, { exact: true }).last()).toBeVisible();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toBeHidden();
    expect(
        await db.domain.findFirstOrThrow({ where: { organizationId: freshOwner.organizationId, name: domainName } }),
    ).toMatchObject({ computeId: null });
});
