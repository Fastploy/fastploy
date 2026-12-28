import type { Locator, Page } from "@playwright/test";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { expectNoViolations } from "./support/axe";
import { expect, storageStateOf, untilVisible } from "./support/fixtures";
import { SEEDED_AT, type SeedData } from "./support/seed";
import type { Role } from "./support/seed/accounts";
import { expectPinnedBaselines, visualTest as test } from "./support/visual-browser";

/**
 * Each screen at the two widths the dashboard is designed for, compared with the committed baselines in
 * e2e/visual.spec.ts-snapshots/, with axe run on the same render. Port pull requests change no baseline; a pull
 * request that means to change the look updates them with `yarn e2e:visual:update` and shows the image diff.
 */
const VIEWPORTS = [
    { name: "desktop", width: 1440, height: 900 },
    { name: "mobile", width: 390, height: 844 },
] as const;

type Viewport = (typeof VIEWPORTS)[number]["name"];

type Screen = {
    name: string;
    /** Whose session opens the screen; a visitor has none. */
    role: Role | "visitor";
    path: (seed: SeedData) => string;
    /** What shows once the screen has its data, so the screenshot never catches a skeleton. */
    ready: (page: Page, seed: SeedData, viewport: Viewport) => Locator[];
    /** A reference screen, drawn in its own scrolling layer over the frame. */
    reference?: true;
};

const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { name, level: 1 });

const screens: Screen[] = [
    {
        name: "overview",
        role: "owner",
        path: () => "/",
        ready: (page) => [heading(page, "0 of 2 Apps running")],
    },
    { name: "projects", role: "owner", path: () => "/projects", ready: (page) => [page.getByText("Storefront")] },
    {
        name: "canvas-app-panel",
        role: "owner",
        path: (seed) => appPath(seed.acme),
        // A phone lists the Apps instead of drawing the canvas, with the same panel over the list.
        ready: (page, seed, viewport) =>
            viewport === "mobile"
                ? [
                      page
                          .getByRole("region", { name: `${seed.acme.appName} settings` })
                          .getByText("No data for this range yet."),
                  ]
                : [
                      page.getByRole("application").getByRole("button", { name: seed.acme.appName, exact: true }),
                      page
                          .getByRole("region", { name: `${seed.acme.appName} settings` })
                          .getByText("No data for this range yet."),
                  ],
    },
    {
        name: "app-settings",
        role: "owner",
        path: (seed) => appPath({ ...seed.acme, tab: "settings" }),
        ready: (page) => [page.getByRole("region", { name: "Danger zone", exact: true })],
    },
    {
        name: "deployments",
        role: "owner",
        path: () => "/deployments",
        ready: (page) => [page.getByText("4h", { exact: true })],
    },
    {
        name: "compute",
        role: "owner",
        path: () => "/compute",
        ready: (page) => [page.getByRole("link", { name: "Add a Server" })],
    },
    {
        name: "backups",
        role: "owner",
        path: () => "/backups",
        ready: (page) => [page.getByText("No Backup schedules")],
    },
    {
        name: "domains",
        role: "owner",
        path: () => "/domains",
        // The list shows each domain as Checking DNS until the page has read its records; nothing answers for the
        // seeded domain's names.
        ready: (page) => [page.getByText("Connect Cloudflare again"), page.getByText("Waiting for DNS")],
    },
    {
        name: "monitoring",
        role: "owner",
        path: () => "/monitoring",
        ready: (page) => [page.getByRole("heading", { name: "Nothing to monitor yet" })],
    },
    {
        name: "settings-team",
        role: "owner",
        path: () => "/settings/team",
        ready: (page) => [page.getByRole("cell", { name: "Mia Member" })],
    },
    {
        name: "settings-integrations",
        role: "owner",
        path: () => "/settings/integrations",
        ready: (page) => [page.getByText("Your own bucket: Cloudflare R2, AWS S3, MinIO and others")],
    },
    {
        name: "settings-cli",
        role: "owner",
        path: () => "/settings/cli",
        ready: (page) => [page.getByText("fastploy doctor", { exact: true })],
    },
    {
        name: "operator-overview",
        role: "operator",
        path: () => "/operator",
        ready: (page) => [page.getByRole("heading", { name: "Platform", exact: true })],
    },
    { name: "docs-home", role: "owner", path: () => "/docs", ready: (page) => [heading(page, "Docs")] },
    {
        name: "docs-page",
        role: "owner",
        path: () => "/docs/domains",
        // The pager comes with the page's Markdown, so the whole page has arrived.
        ready: (page) => [page.getByRole("link", { name: "Next The CLI" })],
    },
    // The docs as a visitor reads them: the slim header with sign in, outside the product's frame.
    { name: "docs-visitor-home", role: "visitor", path: () => "/docs", ready: (page) => [heading(page, "Docs")] },
    {
        name: "docs-visitor-page",
        role: "visitor",
        path: () => "/docs/domains",
        ready: (page) => [
            page.getByRole("link", { name: "Next The CLI" }),
            page.getByRole("link", { name: "Sign in" }),
        ],
    },
    {
        name: "component-gallery",
        role: "owner",
        path: () => "/dev/gallery",
        ready: (page) => [page.getByRole("tabpanel", { name: "Overview" })],
    },
    // The reference screens, drawn over the frame at their full height.
    ...["overview", "canvas", "app-settings", "deployments", "compute"].map(
        (name): Screen => ({
            name: `reference-${name}`,
            role: "owner",
            path: () => `/dev/reference/${name}`,
            ready: (page) => [page.locator("#reference").getByRole("heading", { level: 1 })],
            reference: true,
        }),
    ),
];

/**
 * The frame is one screen tall and only its page (`#page-scroll`), or a reference screen's own layer, scrolls: the window
 * grows by what that scroller hides, so the picture holds the whole page. A page outside the frame scrolls the document.
 */
async function fitPage(page: Page, reference: boolean) {
    if (reference) await expect(page.locator("#reference")).toHaveCount(1);
    const scroller = page.locator(reference ? "#reference" : "#page-scroll");
    if ((await scroller.count()) === 0) return;
    const viewport = page.viewportSize();
    const hidden = await scroller.evaluate((element) => element.scrollHeight - element.clientHeight);
    if (viewport && hidden > 0) await page.setViewportSize({ width: viewport.width, height: viewport.height + hidden });
}

test.beforeAll(async ({ browser }, testInfo) => {
    await expectPinnedBaselines(browser, testInfo);
});

for (const viewport of VIEWPORTS) {
    test.describe(viewport.name, () => {
        test.use({ viewport: { width: viewport.width, height: viewport.height } });

        for (const screen of screens) {
            test.describe(() => {
                test.use({
                    storageState:
                        screen.role === "visitor" ? { cookies: [], origins: [] } : storageStateOf(screen.role),
                });

                test(screen.name, async ({ page, seed }, testInfo) => {
                    await page.clock.install({ time: SEEDED_AT });
                    await page.goto(screen.path(seed));
                    for (const content of screen.ready(page, seed, viewport.name))
                        await expect(content.first()).toBeVisible();
                    await page.evaluate(() => document.fonts.ready);
                    await fitPage(page, screen.reference === true);
                    await expectNoViolations(page, testInfo);
                    // An App's private domain, svc-<appId>, names the seed's random App ID, and the CLI's commands name
                    // the dashboard's address, whose port is chosen per run.
                    await expect(page).toHaveScreenshot(`${screen.name}-${viewport.name}.png`, {
                        fullPage: true,
                        mask: [
                            page.getByText(/^svc-[0-9a-f-]{36}$/),
                            page.locator("pre, code", { hasText: /127\.0\.0\.1:\d+/ }),
                        ],
                    });
                });
            });
        }
    });
}

for (const viewport of VIEWPORTS) {
    test.describe(`${viewport.name} command palette`, () => {
        test.use({
            storageState: storageStateOf("owner"),
            viewport: { width: viewport.width, height: viewport.height },
        });

        test("command palette", async ({ page, seed }, testInfo) => {
            await page.clock.install({ time: SEEDED_AT });
            await page.goto("/dev/gallery");
            await expect(page.getByRole("tabpanel", { name: "Overview" })).toBeVisible();
            const palette = page.getByRole("dialog", { name: "Search or jump" });
            await untilVisible(() => page.keyboard.press("ControlOrMeta+k"), palette);
            await expect(
                palette.getByRole("option", { name: `${seed.acme.projectName} Project`, exact: true }),
            ).toBeVisible();
            await page.evaluate(() => document.fonts.ready);
            await expectNoViolations(page, testInfo);
            await expect(page).toHaveScreenshot(`command-palette-${viewport.name}.png`);
        });
    });
}

test.describe("states the gallery cannot hold still", () => {
    test.use({ storageState: storageStateOf("owner"), viewport: { width: 1440, height: 900 } });

    test("focus ring", async ({ page }) => {
        await page.goto("/dev/gallery");
        const focused = page.getByRole("button", { name: "Focused" });
        await focused.focus();
        await expect(focused).toBeFocused();
        // The ring is drawn outside the button, so the picture takes a margin around it.
        const box = await focused.boundingBox();
        if (!box) throw new Error("The focused button has no box.");
        const clip = { x: box.x - 8, y: box.y - 8, width: box.width + 16, height: box.height + 16 };
        await expect(page).toHaveScreenshot("focus-ring.png", { clip });
    });
});
