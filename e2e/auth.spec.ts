import { chooseFromMenu, expect, signInThroughForm, test, untilVisible } from "./support/fixtures";
import { PASSWORD, USERS } from "./support/seed/accounts";

test("sign up, verify the email, and sign in to the new Organization", async ({ page, mailbox, db, uniqueName }) => {
    const email = `signup-${uniqueName}@example.com`;
    const organizationName = `Initech ${uniqueName}`;
    await page.goto("/auth");
    const organizationField = page.getByLabel("Organization name (optional)");
    await untilVisible(() => page.getByRole("tab", { name: "Create account" }).click(), organizationField);
    await page.getByLabel("Name", { exact: true }).fill("Ada Lovelace");
    await page.getByLabel("Email").fill(email);
    await organizationField.fill(organizationName);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByLabel("Confirm password").fill(PASSWORD);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByText(`Open the link we sent to ${email} within an hour, then sign in.`)).toBeVisible();

    await page.goto(await mailbox.linkIn(email, "Verify your Fastploy email"));
    await expect(page).toHaveURL(/\/auth\?verified=1/);
    await expect(page.getByText("Email verified. Sign in to continue.")).toBeVisible();
    await signInThroughForm(page, email);
    await expect(page.getByRole("button", { name: `Switch organization: ${organizationName}` })).toBeVisible();

    const user = await db.user.findUniqueOrThrow({ where: { email }, include: { members: true } });
    expect(user.emailVerified).toBe(true);
    expect(user.name).toBe("Ada Lovelace");
    expect(user.members).toEqual([expect.objectContaining({ role: "owner" })]);
});

test("sign in lands on the Overview of the person's Organization", async ({ page, newAccount }) => {
    await signInThroughForm(page, newAccount.email);
    await expect(page).toHaveURL("/");
    await expect(
        page.getByRole("button", { name: `Switch organization: ${newAccount.organizationName}` }),
    ).toBeVisible();
});

test("signing in through the form waits out a sign-in request that leaves late", async ({ page, newAccount }) => {
    // On a busy machine the request can leave seconds after the click. The helper must not click again on a page
    // that has signed in and moved on, where the Sign in button is gone.
    await page.addInitScript(() => {
        const send = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
            if (url.pathname === "/api/auth/sign-in/email") await new Promise((resolve) => setTimeout(resolve, 3_000));
            return send(input, init);
        };
    });
    await signInThroughForm(page, newAccount.email);
    await expect(page).toHaveURL("/");
});

test("a wrong password is refused with a message", async ({ page }) => {
    await signInThroughForm(page, USERS.owner, "not-the-right-password");
    await expect(page.getByText("Invalid email or password")).toBeVisible();
    await expect(page).toHaveURL(/\/auth/);
});

test("sign out ends the session", async ({ page, newAccount, db }) => {
    await signInThroughForm(page, newAccount.email);
    await page.waitForURL("/");
    await chooseFromMenu(page, `Account: ${newAccount.email}`, "Sign out");
    await page.getByRole("dialog", { name: "Sign out" }).getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/auth/);
    await expect(page.getByRole("tab", { name: "Sign in" })).toBeVisible();

    await page.goto("/settings/account");
    await expect(page).toHaveURL(/\/auth/);
    expect(await db.session.count({ where: { user: { email: newAccount.email } } })).toBe(0);
});
