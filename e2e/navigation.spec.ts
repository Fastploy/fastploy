import { environmentPath } from "@/shared/utils/dashboard-paths.utils";
import {
    chooseFromMenu,
    expect,
    openDialog,
    signInWithApi,
    storageStateOf,
    test,
    untilVisible,
} from "./support/fixtures";
import { USERS } from "./support/seed/accounts";

test("the Organization switcher moves to another Organization", async ({ page, seed, db }) => {
    // Its own session: switching changes the session's active Organization, which the saved owner session shares.
    await signInWithApi(page, USERS.owner);
    await page.goto("/projects");
    await chooseFromMenu(page, `Switch organization: ${seed.acme.name}`, seed.globex.name);
    await expect(page.getByRole("button", { name: `Switch organization: ${seed.globex.name}` })).toBeVisible();
    await expect(page).toHaveURL("/");

    await page.goto("/projects");
    await expect(page.getByRole("link", { name: `Open ${seed.globex.projectName}` })).toBeVisible();
    await expect(page.getByRole("link", { name: `Open ${seed.acme.projectName}` })).toHaveCount(0);
    const sessions = await db.session.findMany({ where: { user: { email: USERS.owner } } });
    expect(sessions.map(({ activeOrganizationId }) => activeOrganizationId)).toContain(seed.globex.id);
});

test("a signed-out visit to a dashboard page goes to sign-in before any page loads, and back after", async ({
    visitor,
}) => {
    const response = await visitor.goto("/projects");
    await expect(visitor).toHaveURL("/auth?callbackURL=%2Fprojects");
    // The first answer was the redirect itself, not a page that redirects once it loads.
    expect(response?.request().redirectedFrom()?.url()).toMatch(/\/projects$/);
    expect(response?.request().redirectedFrom()?.redirectedFrom()).toBeNull();
});

test.describe("the command palette", () => {
    test.use({ storageState: storageStateOf("owner") });

    test("opens with ⌘K and jumps to a Project", async ({ page, seed }) => {
        await page.goto("/");
        await expect(page.getByRole("button", { name: "Search or jump ⌘K" })).toBeVisible();
        const palette = page.getByRole("dialog");
        await untilVisible(() => page.keyboard.press("ControlOrMeta+k"), palette);
        await palette.getByPlaceholder("Search Apps, Projects, pages and actions").fill(seed.acme.projectName);
        await palette.getByRole("option", { name: `${seed.acme.projectName} Project`, exact: true }).click();
        await expect(page).toHaveURL(environmentPath(seed.acme));
        await expect(page.getByRole("heading", { name: `${seed.acme.projectName}, Production` })).toBeVisible();
    });

    test("runs a command from the keyboard, and jumps with G then a letter", async ({ page }) => {
        await page.goto("/");
        // The Overview reads its data after it loads; a click while it renders may reach the palette twice.
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        const palette = page.getByRole("dialog", { name: "Search or jump" });
        await untilVisible(() => page.getByRole("button", { name: "Search or jump ⌘K" }).click(), palette);
        await expect(palette.getByRole("combobox", { name: "Search or jump" })).toBeFocused();
        await page.keyboard.type("deployments");
        await expect(palette.getByRole("option", { name: "Deployments" })).toHaveAttribute("aria-selected", "true");
        await page.keyboard.press("Enter");
        await expect(page).toHaveURL("/deployments");
        await expect(palette).toBeHidden();

        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        await page.keyboard.press("g");
        await page.keyboard.press("p");
        await expect(page).toHaveURL("/projects");
    });

    test("letter shortcuts turn off under Account, and ⌘K still opens the palette", async ({ page }) => {
        await page.goto("/settings/account");
        const toggle = page.getByRole("switch", { name: "Keyboard shortcuts" });
        await expect(toggle).toBeChecked();
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        await page.keyboard.press("g");
        await page.keyboard.press("p");
        await untilVisible(() => page.keyboard.press("ControlOrMeta+k"), page.getByRole("dialog"));
        await expect(page).toHaveURL("/settings/account");
        await expect(page.getByRole("dialog").getByRole("option", { name: "Projects" })).not.toHaveAttribute(
            "aria-describedby",
        );
    });
});

test.describe("a page whose script fails to load", () => {
    test.use({ storageState: storageStateOf("admin") });

    test("reloads once and works", async ({ page }) => {
        // The first script the page asks for fails, as Chromium fails a request with net::ERR_NETWORK_CHANGED while
        // the machine's network interfaces change. Routing also turns off the cache, so the reload asks again.
        const requested: string[] = [];
        await page.route("**/assets/*.js", (route) => {
            requested.push(route.request().url());
            return requested.length === 1 ? route.abort("connectionfailed") : route.continue();
        });
        await page.goto("/settings/team");
        await openDialog(page, "Invite member");
        expect(requested.filter((url) => url === requested[0])).toHaveLength(2);
    });

    test("reloads only once when the script keeps failing", async ({ page }) => {
        let failing: string | undefined;
        let failures = 0;
        await page.route("**/assets/*.js", (route) => {
            failing ??= route.request().url();
            if (route.request().url() !== failing) return route.continue();
            failures += 1;
            return route.abort("connectionfailed");
        });
        await page.goto("/settings/team");
        await expect.poll(() => failures).toBe(2);
        // The reloaded page fails the same way and stays as it is once it has loaded.
        await page.waitForLoadState("load");
        expect(failures).toBe(2);
    });
});

test.describe("the sidebar", () => {
    test.use({ storageState: storageStateOf("owner") });

    test("lists the workspace's pages, groups Infrastructure, and folds to a rail", async ({ page }) => {
        await page.goto("/");
        const sidebar = page.getByRole("navigation", { name: "Main" });
        for (const name of ["Overview", "Projects", "Deployments", "Monitoring", "Settings", "Docs"]) {
            await expect(sidebar.getByRole("link", { name, exact: true })).toBeVisible();
        }
        await sidebar.getByRole("link", { name: /^Alerts/ }).click();
        await expect(page.getByRole("heading", { name: "Alerts", level: 1 })).toBeVisible();

        const infrastructure = sidebar.getByRole("group", { name: "Infrastructure" });
        await infrastructure.getByRole("link", { name: "Compute" }).click();
        await expect(page).toHaveURL("/compute");
        await infrastructure.getByRole("link", { name: "Domains" }).click();
        await expect(page.getByRole("heading", { name: "Domains", level: 1 })).toBeVisible();

        await sidebar.getByRole("link", { name: "Settings" }).click();
        await expect(page).toHaveURL("/settings/general");

        await page.keyboard.press("[");
        await expect(page.locator(".app")).toHaveAttribute("data-sidebar", "rail");
        await page.keyboard.press("[");
        await expect(page.locator(".app")).toHaveAttribute("data-sidebar", "full");
    });
});

test.describe("tabs kept in the address", () => {
    test.use({ storageState: storageStateOf("owner") });

    test("switch in place on the page they belong to", async ({ page }) => {
        await page.goto("/deployments");
        await page.getByRole("tab", { name: "Builds" }).click();
        await expect(page).toHaveURL("/deployments?view=builds");
        await expect(page.getByRole("tab", { name: "Builds" })).toHaveAttribute("aria-selected", "true");

        await page.goto("/settings/team");
        await page.getByRole("tab", { name: "Groups" }).click();
        await expect(page).toHaveURL(/\/settings\/team\?tab=groups$/);
        await expect(page.getByRole("tab", { name: "Groups" })).toHaveAttribute("aria-selected", "true");
    });
});

test.describe("a page that is not there", () => {
    test.use({ storageState: storageStateOf("owner") });

    test("says so inside the frame, for an unknown Project and any Environment of it", async ({ page }) => {
        const unknown = "00000000-0000-4000-8000-000000000000";
        for (const path of [`/${unknown}`, `/${unknown}/${unknown}`]) {
            await page.goto(path);
            await expect(page.getByRole("heading", { name: "This page isn't here" }), path).toBeVisible();
            await expect(page.getByRole("navigation", { name: "Main" }), path).toBeVisible();
            await page.getByRole("main").getByRole("link", { name: "Projects", exact: true }).click();
            await expect(page).toHaveURL("/projects");
        }
    });

    test("opens a real Project's default Environment for an Environment it does not have", async ({ page, seed }) => {
        await page.goto(`/${seed.acme.projectId}/00000000-0000-4000-8000-000000000000`);
        await expect(page).toHaveURL(environmentPath(seed.acme));
        await expect(page.getByRole("heading", { name: `${seed.acme.projectName}, Production` })).toBeVisible();
    });
});
