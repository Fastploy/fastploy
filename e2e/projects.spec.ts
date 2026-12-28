import { randomUUID } from "node:crypto";
import { appPath, environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { chooseFromMenu, expect, storageStateOf, test } from "./support/fixtures";
import { createCompute } from "./support/seed/compute";
import { createProjectWithApp } from "./support/seed/projects";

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

test("the App panel's Settings filter finds a rare setting, and Show all settings shows the rest", async ({
    page,
    seed,
}) => {
    await page.goto(appPath({ ...seed.acme, tab: "settings" }));
    const settings = page.getByRole("tabpanel", { name: "Settings" });
    await expect(settings.getByPlaceholder("Image default").first()).toBeVisible();
    await expect(settings.getByRole("button", { name: "Add argument" })).toHaveCount(0);
    await expect(settings.getByRole("spinbutton", { name: "User ID" })).toHaveCount(0);

    await settings.getByRole("searchbox", { name: "Filter settings" }).fill("uid");
    await expect(settings.getByRole("spinbutton", { name: "User ID" })).toBeVisible();
    await expect(settings.getByRole("region", { name: "Storage", exact: true })).toBeHidden();

    await settings.getByRole("searchbox", { name: "Filter settings" }).fill("");
    await settings.getByRole("button", { name: /^Show all settings \(\d+ more\)$/ }).click();
    await expect(settings.getByRole("spinbutton", { name: "User ID" })).toBeVisible();
    await expect(settings.getByRole("button", { name: "Add file mount" })).toBeVisible();
    await settings.getByRole("button", { name: "Show fewer settings" }).click();
    await expect(settings.getByRole("spinbutton", { name: "User ID" })).toHaveCount(0);
});

test("deleting an App keeps the canvas's traffic lines to the Apps that stay", async ({
    page,
    freshOwner,
    db,
    uniqueName,
}) => {
    const compute = await createCompute(db, freshOwner.organizationId, new Date());
    const web = await createProjectWithApp(db, freshOwner.organizationId, compute.id, {
        projectName: `Lines ${uniqueName}`,
        appName: "web",
        createdAt: new Date(),
    });
    const { projectId, environmentId } = web;
    // Its deletion is under way, as after Delete App, so the canvas reads itself again until the App is gone.
    const relay = await db.app.create({
        data: {
            name: "relay",
            projectId,
            environmentId,
            sourceType: "CONTAINER",
            containerImageSource: "nginx:1.29",
            deletionStatus: "RUNNING",
        },
    });
    for (const [name, appId] of [
        ["web", web.appId],
        ["relay", relay.id],
    ])
        await db.appDomain.create({
            data: { hostname: `${name}-${uniqueName}.example.com`, port: 80, appId, status: "ACTIVE" },
        });

    await page.goto(environmentPath({ projectId, environmentId }));
    const canvas = page.getByRole("application");
    const line = (name: string) => canvas.getByRole("img", { name: `Traffic from the Internet to ${name}` });
    await expect(line("web")).toBeAttached();
    await expect(line("relay")).toBeAttached();

    await db.app.delete({ where: { id: relay.id } });
    await expect(canvas.getByRole("list", { name: "Public domains" }).getByRole("listitem")).toHaveCount(1);
    await expect(line("relay")).toHaveCount(0);
    // The card has its new size a frame after its row left; the line stays through it.
    await page.evaluate(
        () => new Promise((settled) => requestAnimationFrame(() => requestAnimationFrame(() => settled(undefined)))),
    );
    await expect(line("web")).toBeAttached();
});

test("a log of long lines opens at its newest line, and Jump to latest returns there", async ({ page, seed }) => {
    // No Server runs here, so the App's Replica and its log are answered in place of the API.
    await page.route("**/api/app/apps/*/replicas", (route) =>
        route.fulfill({
            json: [
                {
                    replicaId: "replica-1",
                    serverName: "server-1",
                    phase: "RUNNING",
                    ready: true,
                    draining: false,
                    restarts: 0,
                    serverReach: "CONNECTED",
                },
            ],
        }),
    );
    const text = Array.from({ length: 100 }, (_, index) => {
        const time = new Date(Date.UTC(2026, 0, 1, 10, index)).toISOString();
        return `${time} checkpoint ${index + 1} complete: ${"wrote 1 buffers (0.0%), wrote 1 SLRU buffers; ".repeat(8)}\n`;
    }).join("");
    await page.route("**/api/replica-logs", (route) =>
        route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify(text)}\n\n` }),
    );
    await page.goto(appPath({ ...seed.acme, tab: "logs" }));
    const log = page.getByRole("log", { name: "Application logs" });
    const newest = log.getByText(/^checkpoint 100 complete/);
    await expect(newest).toBeInViewport({ ratio: 0.9 });

    const latest = page.getByRole("button", { name: "Jump to latest" });
    await expect(latest).toHaveCount(0);
    await log.hover();
    await page.mouse.wheel(0, -600);
    await expect(newest).not.toBeInViewport();
    await latest.click();
    await expect(newest).toBeInViewport({ ratio: 0.9 });
    await expect(latest).toHaveCount(0);
});

test("a click on a deploying App opens that deploy's log, from its card, over another tab, and on a phone", async ({
    page,
    freshOwner,
    db,
    uniqueName,
}) => {
    const createdAt = new Date();
    const compute = await createCompute(db, freshOwner.organizationId, createdAt);
    const web = await createProjectWithApp(db, freshOwner.organizationId, compute.id, {
        projectName: `Deploying ${uniqueName}`,
        appName: "web",
        createdAt,
    });
    const id = randomUUID();
    await db.appDeployment.create({
        data: { id, appId: web.appId, status: "DEPLOYING", trigger: "deploy", forceBuild: false },
    });
    const canvas = page.getByRole("application");
    const deploying = canvas.getByRole("button", { name: /^Deploying/ });
    const deployments = page.getByRole("tab", { name: "Deployments", exact: true });
    const itsLog = appPath({ ...web, tab: "deployments", logs: id });
    const showsItsLog = async () => {
        await expect(deployments).toHaveAttribute("aria-selected", "true");
        await expect(page).toHaveURL(itsLog);
    };

    await page.goto(environmentPath(web));
    await deploying.click();
    await showsItsLog();
    await page.getByRole("tab", { name: "Settings", exact: true }).click();
    await expect(deployments).toHaveAttribute("aria-selected", "false");
    await canvas.getByRole("button", { name: "web", exact: true }).click();
    await showsItsLog();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(environmentPath(web));
    await page.getByRole("button", { name: /^web.*Deploying/ }).click();
    await showsItsLog();

    // Once it failed, its card still leads to the log, and the App itself opens on its Overview.
    await db.appDeployment.update({ where: { id }, data: { status: "ERROR", errorMessage: "It never answered." } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(environmentPath(web));
    await canvas.getByRole("button", { name: "Failed" }).click();
    await showsItsLog();
    await page.goto(environmentPath(web));
    await canvas.getByRole("button", { name: "web", exact: true }).click();
    await expect(page.getByRole("tab", { name: "Overview", exact: true })).toHaveAttribute("aria-selected", "true");
});

/** A reference to the worker App's host, spelled out so it isn't mistaken for a template placeholder. */
const WORKER_HOST = `$${"{{"}worker.HOST}}`;

test("a variable added in the Table suggests another App's reference, and Raw shows it after the save", async ({
    page,
    freshOwner,
    db,
    uniqueName,
}) => {
    const app = await db.$transaction(async (transaction) => {
        const createdAt = new Date();
        const compute = await createCompute(transaction, freshOwner.organizationId, createdAt);
        const seeded = await createProjectWithApp(transaction, freshOwner.organizationId, compute.id, {
            projectName: `Variables ${uniqueName}`,
            appName: "web",
            createdAt,
        });
        await transaction.app.create({
            data: {
                name: "worker",
                projectId: seeded.projectId,
                environmentId: seeded.environmentId,
                sourceType: "CONTAINER",
                containerImageSource: "nginx:1.29",
                createdAt,
            },
        });
        return seeded;
    });
    await page.goto(appPath({ ...app, tab: "variables" }));
    const variables = page.getByRole("tabpanel", { name: "Variables" });
    // The tab opens on the variables to read; the editor is a click away.
    await expect(variables.getByText("No variables yet.")).toBeVisible();
    await variables.getByRole("button", { name: "Edit variables" }).click();
    await expect(variables.getByRole("radio", { name: "Table" })).toBeChecked();

    await variables.getByRole("button", { name: "Add variable" }).click();
    await variables.getByRole("textbox", { name: "Name of variable 1" }).fill("WORKER_HOST");
    const value = variables.getByRole("combobox", { name: "Value of WORKER_HOST" });
    await value.pressSequentially(WORKER_HOST.slice(0, 6));
    await expect(page.getByRole("listbox", { name: "Reference variables" })).toBeVisible();
    await page.getByRole("option", { name: /worker\.HOST/ }).click();
    await expect(value).toHaveValue(WORKER_HOST);
    await variables.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "unsaved change" })).toHaveCount(0);

    await variables.getByRole("radio", { name: "Raw" }).check();
    await page.reload();
    await expect(variables.getByRole("list", { name: "Variables" }).getByText("WORKER_HOST")).toBeVisible();
    await variables.getByRole("button", { name: "Edit variables" }).click();
    await expect(variables.getByRole("radio", { name: "Raw" })).toBeChecked();
    await variables.getByRole("button", { name: /reveal values/i }).click();
    await expect(variables.getByRole("textbox", { name: "Variables" })).toContainText(`WORKER_HOST=${WORKER_HOST}`);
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

    await chooseFromMenu(page, "Review 1 change", "Review changes");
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

test("an Environment is duplicated with its Apps into a new Environment", async ({ page, freshOwner, db }) => {
    const compute = await db.compute.create({
        data: { organizationId: freshOwner.organizationId, name: "Main", status: "READY" },
    });
    const { projectId, environmentId } = await createProjectWithApp(db, freshOwner.organizationId, compute.id, {
        projectName: "Docs site",
        appName: "web",
        createdAt: new Date(),
    });
    await page.goto(environmentPath({ projectId, environmentId }));
    await chooseFromMenu(page, "Environment: Production", "Duplicate Environment");
    const dialog = page.getByRole("dialog", { name: "Duplicate Production" });
    await dialog.getByLabel("Name").fill("Staging");
    await dialog.getByRole("button", { name: "Duplicate Environment" }).click();

    await expect(page.getByRole("button", { name: "Environment: Staging" })).toBeVisible();
    await expect(page.getByRole("application").getByRole("button", { name: "web", exact: true })).toBeVisible();
    const staging = await db.environment.findFirstOrThrow({ where: { projectId, name: "Staging" } });
    expect(staging).toMatchObject({ type: "STAGING", protected: false, deployedAt: null });
    const copy = await db.app.findFirstOrThrow({ where: { environmentId: staging.id }, include: { appPorts: true } });
    expect(copy).toMatchObject({ name: "web", containerImageSource: "nginx:1.29" });
    expect(copy.appPorts.map(({ port }) => port)).toEqual([80]);
});

test("a Project without Apps is deleted with a plain confirm", async ({ page, freshOwner, db }) => {
    const compute = await db.compute.create({
        data: { organizationId: freshOwner.organizationId, name: "Main", status: "READY" },
    });
    const project = await db.project.create({ data: { organizationId: freshOwner.organizationId, name: "Scratch" } });
    await db.environment.create({
        data: {
            id: crypto.randomUUID(),
            organizationId: freshOwner.organizationId,
            projectId: project.id,
            computeId: compute.id,
            name: "Production",
            slug: "production",
        },
    });
    await page.goto("/projects");
    await chooseFromMenu(page, "Open Scratch menu", "Delete Project");
    const dialog = page.getByRole("dialog", { name: "Delete Scratch?" });
    await expect(dialog.getByText("It has no Apps, so no data is lost.")).toBeVisible();
    await expect(dialog.getByRole("textbox")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Delete Project" }).click();

    await expect(dialog).toBeHidden();
    await expect
        .poll(async () => (await db.project.findUnique({ where: { id: project.id } }))?.deletionRequestedAt ?? "gone")
        .not.toBeNull();
});

test.describe("a new Organization", () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test("New Project asks its name, and its canvas stages what is added until Deploy", async ({
        page,
        freshOwner,
        db,
    }) => {
        const { organizationId } = freshOwner;
        const compute = await createCompute(db, organizationId, new Date());
        await page.goto("/projects");
        // The empty state's New Project opens the header's dialog.
        await expect(page.getByText("No Projects yet")).toBeVisible();
        await page.getByRole("button", { name: "New Project" }).last().click();
        const dialog = page.getByRole("dialog", { name: "New Project" });
        // With one Compute there is nothing to choose.
        await expect(dialog.getByRole("combobox", { name: "Runs on" })).toHaveCount(0);
        await dialog.getByRole("textbox", { name: "Name" }).fill("Storefront");
        await dialog.getByRole("button", { name: "Create" }).click();

        await expect(page.getByRole("heading", { name: "Storefront, Production", level: 1 })).toBeVisible();
        const project = await db.project.findFirstOrThrow({
            where: { organizationId },
            include: { environments: true },
        });
        expect(project.name).toBe("Storefront");
        expect(project.environments).toEqual([expect.objectContaining({ type: "PRODUCTION", computeId: compute.id })]);

        // A database asks its version, then waits on the canvas with the next App until Deploy.
        await page.getByRole("button", { name: /^A database/ }).click();
        const databases = page.getByRole("dialog", { name: "Database", exact: true });
        await databases.getByRole("option", { name: /^PostgreSQL/ }).click();
        const menu = page.getByRole("dialog");
        await expect(menu.getByRole("combobox", { name: "Version" })).toHaveText("PostgreSQL 18 · 18.7 · recommended");
        await menu.getByRole("button", { name: "Add PostgreSQL" }).click();
        await expect(page.getByRole("status").filter({ hasText: "1 App to deploy" })).toBeVisible();

        await page.getByRole("button", { name: "New", exact: true }).click();
        await page
            .getByRole("dialog", { name: "Add to Production" })
            .getByRole("option", { name: /^Empty App/ })
            .click();
        await expect(page.getByRole("status").filter({ hasText: "2 Apps to deploy" })).toBeVisible();
        const apps = await db.app.findMany({ where: { projectId: project.id }, include: { deployments: true } });
        expect(apps.map(({ deployments }) => deployments)).toEqual([[], []]);
    });
});
