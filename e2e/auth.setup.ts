import { expect, signInThroughForm, storageStateOf, test } from "./support/fixtures";
import { type Role, USERS } from "./support/seed/accounts";

for (const role of Object.keys(USERS) as Role[]) {
    test(`sign in as the ${role}`, async ({ page }) => {
        await signInThroughForm(page, USERS[role]);
        await expect(page).toHaveURL((url) => !url.pathname.startsWith("/auth"));
        await page.context().storageState({ path: storageStateOf(role) });
    });
}
