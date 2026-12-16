import path from "node:path";
import { test as base, expect, type Locator, type Page, type Request } from "@playwright/test";
import { pinnedBrowser } from "./browser-server";
import { ENV_BASE_URL, ENV_DATABASE_URL, ENV_MAILPIT_URL, ENV_SEED, OUTPUT_DIR } from "./environment";
import { Mailbox } from "./mailbox";
import { prismaClient, type SeedData } from "./seed";
import { createOrganization, createUser, PASSWORD, type Role } from "./seed/accounts";

/** The saved session of a seeded role, signed in once through the form by auth.setup.ts. */
export const storageStateOf = (role: Role) => path.join(OUTPUT_DIR, "auth", `${role}.json`);

/** Where global setup started Fastploy, read from the environment the workers inherit from it. */
type Environment = { baseURL: string; databaseUrl: string; mailpitUrl: string; seed: SeedData };

function readEnvironment(): Environment {
    const value = (name: string) => {
        const found = process.env[name];
        if (!found) throw new Error(`${name} is not set: run the suite with Playwright, whose global setup sets it.`);
        return found;
    };
    return {
        baseURL: value(ENV_BASE_URL),
        databaseUrl: value(ENV_DATABASE_URL),
        mailpitUrl: value(ENV_MAILPIT_URL),
        seed: JSON.parse(value(ENV_SEED)),
    };
}

/** Which test of the run this is: workers run in parallel, and each counts its own tests. */
type TestId = { workerIndex: number; count: number };
let testCount = 0;

/**
 * A client address of the test's own, one per browser. Better Auth and registration rate-limit by the address the
 * proxy in front of Fastploy reports; without one, every test would share one budget of five sign-ins a minute.
 */
function clientAddress({ workerIndex, count }: TestId, browser: number) {
    return `10.${(workerIndex * 2 + browser) % 256}.${Math.floor(count / 256) % 256}.${count % 256}`;
}

type Database = ReturnType<typeof prismaClient>;
export type Account = { email: string; organizationId: string; organizationName: string };

type Fixtures = {
    testId: TestId;
    seed: SeedData;
    mailbox: Mailbox;
    /** A label no other test uses, for emails and names the test creates. */
    uniqueName: string;
    /** A new owner of a new Organization, not signed in. */
    newAccount: Account;
    /** A new owner of a new Organization, signed in, for a test that changes data. */
    freshOwner: Account;
    /** A second person in their own browser, signed out, beside the test's `page`. */
    visitor: Page;
};
type WorkerFixtures = { environment: Environment; db: Database };

export async function signInThroughForm(page: Page, email: string, password = PASSWORD) {
    await page.goto("/auth");
    // Submitted before React hydrates, the form posts natively to /auth and comes back empty without signing in, so
    // the form is filled and sent again until the browser asks Better Auth to sign in. On a busy machine that request
    // can leave seconds after the click, and once it has left, the form is never sent again: the page may have signed
    // in and moved on, and a click on its Sign in button would wait for the rest of the test. The actions have their
    // own timeouts for the same reason.
    let sent = false;
    const watch = (request: Request) => {
        if (new URL(request.url()).pathname === "/api/auth/sign-in/email") sent = true;
    };
    page.on("request", watch);
    try {
        await expect(async () => {
            if (!sent) {
                await page.getByLabel("Email").fill(email, { timeout: 5_000 });
                await page.getByLabel("Password").fill(password, { timeout: 5_000 });
                await page.getByRole("button", { name: "Sign in" }).click({ timeout: 5_000 });
            }
            await expect.poll(() => sent, { timeout: 2_000 }).toBe(true);
        }).toPass();
    } finally {
        page.off("request", watch);
    }
}

/**
 * Acts until `result` shows. A page that has just loaded may not be hydrated yet: a click on its server-rendered
 * button, or typing into its form, does nothing until React takes over, so the action repeats until it takes effect.
 */
export async function untilVisible(action: () => Promise<unknown>, result: Locator) {
    await expect(async () => {
        await action();
        await expect(result).toBeVisible({ timeout: 1_000 });
    }).toPass();
}

/**
 * Opens a menu and chooses an item. A list that refetches after a save re-renders its rows, which closes a menu
 * opened on one, so the menu is opened again until the item takes the key.
 */
export async function chooseFromMenu(page: Page, menu: string, item: string) {
    const button = page.getByRole("button", { name: menu });
    // A menu that is still animating closed after a dialog it opened shows its items too; only an open one counts.
    // An Organization in the switcher is a checked item; most menus hold plain ones.
    const open = page.locator('[role="menu"][data-state="open"]');
    const menuItem = open.getByRole("menuitem", { name: item }).or(open.getByRole("menuitemcheckbox", { name: item }));
    await expect(async () => {
        // A click on the button of an open menu would close it.
        if ((await button.getAttribute("aria-expanded")) !== "true") await button.click({ timeout: 5_000 });
        await expect(menuItem).toBeVisible({ timeout: 1_000 });
        // The keyboard chooses it: a menu near the bottom of the window can keep re-placing itself, which a click waits on.
        await menuItem.press("Enter", { timeout: 2_000 });
    }).toPass();
}

/** Opens a dialog with the button of that name and returns it. */
export async function openDialog(page: Page, button: string, dialog = button) {
    const opened = page.getByRole("dialog", { name: dialog });
    await untilVisible(() => page.getByRole("button", { name: button }).click(), opened);
    return opened;
}

/** A new session of its own, for a test that changes session state such as the active Organization. */
export async function signInWithApi(page: Page, email: string) {
    const response = await page.request.post("/api/auth/sign-in/email", {
        data: { email, password: PASSWORD },
        headers: { origin: readEnvironment().baseURL },
    });
    expect(response.ok(), await response.text()).toBe(true);
}

export const test = base.extend<Fixtures, WorkerFixtures>({
    // On CI the browser runs in the pinned image (e2e/support/browser-server.ts), in a network namespace of its own.
    // The CI VM runs several jobs at once, and each container they start adds an interface to the VM's network;
    // Chromium on the VM itself takes every such change as a network change and fails the requests in flight with
    // net::ERR_NETWORK_CHANGED. Inside a container it sees only its own interfaces.
    ...(process.env.CI ? { connectOptions: pinnedBrowser } : {}),
    environment: [
        // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructuring pattern, even an empty one.
        async ({}, use) => use(readEnvironment()),
        { scope: "worker" },
    ],
    db: [
        async ({ environment }, use) => {
            const db = prismaClient(environment.databaseUrl);
            await use(db);
            await db.$disconnect();
        },
        { scope: "worker" },
    ],
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructuring pattern, even an empty one.
    testId: async ({}, use, testInfo) => {
        testCount += 1;
        await use({ workerIndex: testInfo.workerIndex, count: testCount });
    },
    baseURL: async ({ environment }, use) => use(environment.baseURL),
    extraHTTPHeaders: async ({ testId }, use) => use({ "cf-connecting-ip": clientAddress(testId, 0) }),
    seed: async ({ environment }, use) => use(environment.seed),
    mailbox: async ({ environment }, use) => use(new Mailbox(environment.mailpitUrl)),
    uniqueName: async ({ testId }, use) => use(`${testId.workerIndex}-${testId.count}`),
    newAccount: async ({ db, uniqueName }, use) => {
        const email = `owner-${uniqueName}@fresh.example.com`;
        const organizationName = `Fresh ${uniqueName}`;
        const organizationId = await db.$transaction(async (transaction) =>
            createOrganization(transaction, organizationName, await createUser(transaction, email)),
        );
        await use({ email, organizationId, organizationName });
    },
    freshOwner: async ({ newAccount, page }, use) => {
        await signInWithApi(page, newAccount.email);
        await use(newAccount);
    },
    visitor: async ({ browser, baseURL, locale, timezoneId, testId }, use) => {
        // Contexts made in a test start from the test's options, its saved session included; this one has none.
        const context = await browser.newContext({
            storageState: { cookies: [], origins: [] },
            baseURL,
            locale,
            timezoneId,
            extraHTTPHeaders: { "cf-connecting-ip": clientAddress(testId, 1) },
        });
        await use(await context.newPage());
        await context.close();
    },
});

export { expect };
