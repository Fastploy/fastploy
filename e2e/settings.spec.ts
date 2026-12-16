import type { Page } from "@playwright/test";
import { chooseFromMenu, expect, openDialog, storageStateOf, test, untilVisible } from "./support/fixtures";
import { USERS } from "./support/seed/accounts";

test("the Organization name saves", async ({ page, freshOwner, db, uniqueName }) => {
    const name = `Renamed ${uniqueName}`;
    await page.goto("/settings/general");
    const save = page.getByRole("button", { name: "Save" });
    await untilVisible(() => page.getByRole("textbox", { name: "Organization name" }).fill(name), save);
    // The sidebar reads the name from /me, which the save made stale: it changes without a reload, so a mark left
    // on this document is still there once the new name shows.
    await page.evaluate(() => Object.assign(window, { stillTheSamePage: true }));
    await save.click();
    await expect(page.getByRole("button", { name: `Switch organization: ${name}` })).toBeVisible();
    expect(await page.evaluate(() => (window as { stillTheSamePage?: boolean }).stillTheSamePage)).toBe(true);
    await page.reload();
    await expect(page.getByRole("textbox", { name: "Organization name" })).toHaveValue(name);
    expect((await db.organization.findUniqueOrThrow({ where: { id: freshOwner.organizationId } })).name).toBe(name);
});

test("a change made elsewhere through the API reaches an open page without a reload", async ({
    page,
    freshOwner,
    uniqueName,
    baseURL,
}) => {
    // The page joins the Organization's room once its live-changes socket connects, after the sidebar shows; a
    // change published before that never reaches it, so the rename waits for the join to be sent.
    const joinedOrganization = new Promise<void>((resolve) => {
        page.on("websocket", (socket) =>
            socket.on("framesent", ({ payload }) => {
                if (typeof payload === "string" && payload.includes('"subscribe",{"topic":"organization"}')) resolve();
            }),
        );
    });
    await page.goto("/projects");
    await expect(
        page.getByRole("button", { name: `Switch organization: ${freshOwner.organizationName}` }),
    ).toBeVisible();
    await joinedOrganization;
    const name = `Live ${uniqueName}`;
    // Another tab of the same person renames the Organization through the dashboard's API.
    const renamed = await page.request.post("/api/app/organization/name", {
        headers: { origin: new URL(baseURL ?? "").origin, "content-type": "application/json" },
        data: { name },
    });
    expect(renamed.status()).toBe(200);
    // The server publishes the change to the Organization's room; this page's /me query reads it again.
    await expect(page.getByRole("button", { name: `Switch organization: ${name}` })).toBeVisible();
});

test.describe("Team", () => {
    test.use({ storageState: storageStateOf("admin") });

    test("lists each member with their role", async ({ page }) => {
        await page.goto("/settings/team");
        await expect(page.getByRole("tab", { name: "Members", selected: true })).toBeVisible();
        for (const [email, role] of [
            [USERS.owner, "Owner"],
            [USERS.admin, "Admin"],
            [USERS.member, "Member"],
        ]) {
            const row = page.getByRole("row").filter({ hasText: email });
            await expect(row).toBeVisible();
            await expect(
                row.getByRole(role === "Member" ? "combobox" : "button", { name: new RegExp(role) }),
            ).toBeVisible();
        }
    });
});

test.describe("Notification Webhooks", () => {
    /** A Webhook's row in the list, by its name. */
    const webhookRow = (page: Page, name: string) => page.locator("[data-webhook]").filter({ hasText: name });

    async function addWebhook(page: Page, name: string) {
        await page.goto("/settings/notifications");
        const add = await openDialog(page, "Add Webhook");
        await add.getByLabel("Name").fill(name);
        await add.getByLabel("Webhook URL").fill("https://hooks.example.com/services/deploy-feed");
        await add.getByRole("button", { name: "Add Webhook" }).click();
        await expect(add).toHaveCount(0);
        await expect(webhookRow(page, name)).toContainText("hooks.example.com");
    }

    /** Opens the Edit dialog from the Webhook's row and checks it starts from `name`. */
    async function editWebhook(page: Page, name: string) {
        await chooseFromMenu(page, `${name} options`, "Edit");
        const dialog = page.getByRole("dialog", { name: "Edit Webhook" });
        await expect(dialog.getByLabel("Name")).toHaveValue(name);
        return dialog;
    }

    async function rename(page: Page, from: string, to: string) {
        const dialog = await editWebhook(page, from);
        await dialog.getByLabel("Name").fill(to);
        await dialog.getByRole("button", { name: "Save changes" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(webhookRow(page, to)).toBeVisible();
    }

    test("one is created, edited twice, and deleted", async ({ page, freshOwner, db }) => {
        const saved = () => db.notificationWebhook.findMany({ where: { organizationId: freshOwner.organizationId } });
        await addWebhook(page, "Deploy feed");
        await rename(page, "Deploy feed", "Release feed");
        expect(await saved()).toEqual([expect.objectContaining({ name: "Release feed" })]);

        // The second edit starts from the saved name, changes what it sends, and keeps that name.
        const dialog = await editWebhook(page, "Release feed");
        await dialog.getByRole("checkbox", { name: "Alerts" }).uncheck();
        await dialog.getByRole("button", { name: "Save changes" }).click();
        await expect(dialog).toHaveCount(0);
        const row = webhookRow(page, "Release feed");
        await expect(row).toContainText("Deployments failed");
        await expect(row).not.toContainText("Alerts");
        const [webhook] = await saved();
        expect(webhook.name).toBe("Release feed");
        expect(webhook.events).not.toContain("alerts");

        await chooseFromMenu(page, "Release feed options", "Delete");
        const confirm = page.getByRole("dialog", { name: "Delete Release feed?" });
        await confirm.getByRole("button", { name: "Delete Webhook" }).click();
        await expect(row).toHaveCount(0);
        expect(await saved()).toEqual([]);
    });
});

test.describe("Account", () => {
    test.use({ storageState: storageStateOf("owner") });

    test("the time zone choice is remembered by this browser", async ({ page }) => {
        await page.goto("/settings/account");
        const zones = page.getByRole("radiogroup", { name: "Time zone" });
        await expect(zones.getByRole("radio", { name: "Your time zone", checked: true })).toBeVisible();
        await expect(page.getByText("This browser is in Europe/Berlin")).toBeVisible();
        const utc = zones.getByRole("radio", { name: "UTC", checked: true });
        await untilVisible(() => zones.getByRole("radio", { name: "UTC" }).click(), utc);
        await page.reload();
        await expect(utc).toBeVisible();
    });
});

test("an API key is created, works, and stops working once deleted", async ({ page, freshOwner, request }) => {
    await page.goto("/settings/cli");
    await page.getByRole("link", { name: "Manage API keys" }).click();
    await expect(page).toHaveURL("/settings/account#api-keys");
    const create = await openDialog(page, "Create API key");
    await create.getByLabel("Name").fill("CI deploys");
    await create.getByRole("button", { name: "Create key" }).click();
    const reveal = page.getByRole("dialog", { name: "CI deploys" });
    const rawKey = (await reveal.getByText(/^[\w-]{64}$/).textContent()) ?? "";
    const whoami = () => request.get("/api/v1/whoami", { headers: { authorization: `Bearer ${rawKey}` } });
    expect((await whoami()).status()).toBe(200);
    expect(await (await whoami()).text()).toContain(freshOwner.email);
    await reveal.getByRole("button", { name: "Done" }).click();
    await expect(reveal).toHaveCount(0);
    await expect(page.getByRole("row").filter({ hasText: "CI deploys" })).toBeVisible();

    await page.getByRole("button", { name: "Delete API key CI deploys" }).click();
    const confirm = page.getByRole("dialog", { name: "Delete CI deploys?" });
    await confirm.getByRole("textbox").fill("CI deploys");
    await confirm.getByRole("button", { name: "Delete key" }).click();
    await expect(page.getByText("No API keys yet")).toBeVisible();
    expect((await whoami()).status()).toBe(401);
});
