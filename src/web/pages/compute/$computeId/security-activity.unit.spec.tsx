import { cleanup, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { securityContracts } from "@/shared/contracts/app/security";
import SecurityActivity from "./security-activity";

afterEach(cleanup);

function renderActivity(activity: unknown[]) {
    const api = createTestApi();
    api.answer(securityContracts.listComputeSecurityActivity, activity);
    render(
        <api.wrapper>
            <SecurityActivity computeId="compute-1" />
        </api.wrapper>,
    );
    return api;
}

it("lists what happened, who did it and on which Server, newest first", async () => {
    const api = renderActivity([
        {
            id: "a-2",
            createdAt: new Date(Date.now() - 3 * 3_600_000),
            action: "server.sign_in",
            summary: "Sign-in: root from 203.0.113.4 by SSH key",
            serverName: "test-bed-1",
            actor: { type: "SYSTEM", name: "Fastploy" },
        },
        {
            id: "a-1",
            createdAt: new Date(Date.now() - 48 * 3_600_000),
            action: "security.lockdown.change",
            summary: "Set the lockdown to Strict",
            serverName: null,
            actor: { type: "USER", name: "owner@example.com" },
        },
    ]);
    expect(await screen.findByText("test-bed-1")).toBeTruthy();
    const rows = screen.getAllByText(/Sign-in: root|Set the lockdown/).map((row) => row.textContent);
    expect(rows).toEqual(["Sign-in: root from 203.0.113.4 by SSH key", "Set the lockdown to Strict"]);
    expect(screen.getByText("owner@example.com")).toBeTruthy();
    expect(screen.getByText("3 hours ago")).toBeTruthy();
    expect(api.calls[0]?.params).toEqual({ computeId: "compute-1" });
});

it("says when nothing happened yet", async () => {
    renderActivity([]);
    expect(await screen.findByText(/^No security activity yet/)).toBeTruthy();
});
