import { expect, openDialog, storageStateOf, test } from "./support/fixtures";
import { PASSWORD } from "./support/seed/accounts";

test.use({ storageState: storageStateOf("admin") });

test("an admin invites a Member, who signs up from the link and joins with Member access", async ({
    page,
    visitor,
    mailbox,
    db,
    seed,
    uniqueName,
}) => {
    // Inherently long: two people in two browsers, two emails, a sign-up, a sign-in and the acceptance, about a
    // dozen page loads in one flow that only means something whole. The rest of the suite keeps the 30 s default.
    test.setTimeout(60_000);
    const email = `invitee-${uniqueName}@example.com`;
    await page.goto("/settings/team");
    const dialog = await openDialog(page, "Invite member");
    await dialog.getByLabel("Email").fill(email);
    await expect(dialog.getByRole("combobox", { name: "Access" })).toHaveText("Member");
    await dialog.getByRole("button", { name: "Send invitation" }).click();
    await expect(page.getByText("Invitation sent")).toBeVisible();
    await expect(page.getByText(email)).toBeVisible();

    // The invitee opens the emailed link in their own browser, creates an account, and verifies the address.
    await visitor.goto(await mailbox.linkIn(email, `Join ${seed.acme.name} on Fastploy`));
    await expect(visitor.getByRole("heading", { name: `Join ${seed.acme.name}` })).toBeVisible();
    await visitor.getByRole("link", { name: "Create account" }).click();
    await visitor.waitForURL(/\/auth\?tab=signup&callbackURL=/);
    await expect(visitor.getByRole("tab", { name: "Create account", selected: true })).toBeVisible();
    await expect(visitor.getByText("You join the Organization that invited you.")).toBeVisible();
    await visitor.getByLabel("Name", { exact: true }).fill("Grace Hopper");
    await visitor.getByLabel("Email").fill(email);
    await visitor.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await visitor.getByLabel("Confirm password").fill(PASSWORD);
    await visitor.getByRole("button", { name: "Create account" }).click();
    await expect(visitor.getByText(`Open the link we sent to ${email} within an hour, then sign in.`)).toBeVisible();
    await visitor.goto(await mailbox.linkIn(email, "Verify your Fastploy email"));

    // Signing in continues to the invitation.
    await visitor.getByLabel("Email").fill(email);
    await visitor.getByLabel("Password").fill(PASSWORD);
    await visitor.getByRole("button", { name: "Sign in" }).click();
    await visitor.waitForURL(/\/accept-invitation/);
    await visitor.getByRole("button", { name: "Accept invitation" }).click();
    await expect(visitor).toHaveURL("/");
    await expect(visitor.getByRole("button", { name: `Switch organization: ${seed.acme.name}` })).toBeVisible();

    await visitor.goto("/projects");
    await expect(visitor.getByRole("link", { name: `Open ${seed.acme.projectName}` })).toBeVisible();
    // A Member's Settings hold only their own account; access.spec.ts covers opening Team directly.
    await visitor.goto("/settings");
    await expect(visitor.getByRole("heading", { name: "Account and security", level: 1 })).toBeVisible();
    await expect(visitor.getByRole("link", { name: "Team" })).toHaveCount(0);

    const member = await db.member.findFirstOrThrow({
        where: { organizationId: seed.acme.id, user: { email } },
        include: { userGroup: true },
    });
    expect(member.role).toBe("member");
    expect(member.userGroup?.name).toBe("Member");
});
