import { cleanup, render, screen } from "@testing-library/react";

import { createTestRouter } from "@/__tests__/router-test.utils";
import SettingsNavigation from "./settings-navigation";

afterEach(cleanup);

// The platform settings live in the operator console, behind `platform` access on /api/app/operator/settings.
it("does not expose platform settings to an organization admin in tenant navigation", () => {
    render(<SettingsNavigation isAdmin={true} />, { wrapper: createTestRouter("/settings/account").wrapper });
    expect(screen.getByRole("link", { name: "Team" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Platform settings" })).toBeNull();
});
