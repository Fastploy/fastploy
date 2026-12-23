const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/web/pages/auth/login-form", () => ({
    default: ({ onSignedIn }: { onSignedIn: () => void }) => (
        <button type="button" onClick={onSignedIn}>
            Sign in
        </button>
    ),
}));

import { useQueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import { useApiQuery } from "./api/use-api";
import { AppProviders } from "./app-providers";

const me = {
    user: { id: "u", email: "a@example.com", name: "A", twoFactorEnabled: false },
    organization: { id: "org-1", name: "Acme", role: "owner" },
    organizations: [{ id: "org-1", name: "Acme" }],
    platformRole: null,
    can: {
        manageOrganization: true,
        manageTeam: true,
        manageIntegrations: true,
        manageCompute: true,
        manageDomains: true,
        accessBackups: true,
        operator: null,
    },
    projects: {},
    apps: {},
};
const signedInResponse = () =>
    new Response(JSON.stringify(me), { status: 200, headers: { "content-type": "application/json" } });

const problem = (status: number) =>
    new Response(JSON.stringify({ type: "about:blank", title: "Problem", status }), {
        status,
        headers: { "content-type": "application/problem+json" },
    });

function Me({ onClient }: { onClient?: (client: ReturnType<typeof useQueryClient>) => void }) {
    const client = useQueryClient();
    useEffect(() => {
        onClient?.(client);
    }, [client, onClient]);
    const me = useApiQuery(appContracts.getMe);
    return <p>{me.isError ? "failed" : "loading"}</p>;
}

let routing = createTestRouter("/p-1/e-1");
beforeEach(() => {
    routing = createTestRouter("/p-1/e-1");
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.fetch.mockReset();
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe("AppProviders", () => {
    it("asks a signed-in person whose session ended to sign in again, then reads everything again on the same page", async () => {
        mocks.fetch.mockImplementation(async () => signedInResponse());
        let queryClient: ReturnType<typeof useQueryClient> | undefined;
        render(
            <AppProviders>
                <Me onClient={(client) => (queryClient = client)} />
            </AppProviders>,
            { wrapper: routing.wrapper },
        );
        await waitFor(() => expect(queryClient).toBeDefined());
        const client = queryClient as NonNullable<typeof queryClient>;
        await waitFor(() => expect(client.getQueryData(keys.of(appContracts.getMe))).toBeDefined());
        mocks.fetch.mockImplementation(async () => problem(401));
        await act(async () => client.invalidateQueries());
        await waitFor(() => expect(screen.getByRole("dialog", { name: "Sign in again" })).toBeTruthy());
        const invalidate = vi.spyOn(client, "invalidateQueries");
        // The form loads apart; until it is there its place holds the same fields and a button that waits.
        await waitFor(() => expect(screen.queryByRole("status", { name: "Loading the sign-in form" })).toBeNull());
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(invalidate).toHaveBeenCalledWith();
        // The page stayed: the same component is still there.
        expect(screen.getByText(/loading|failed/)).toBeTruthy();
    });

    it("does not ask someone who was never signed in", async () => {
        mocks.fetch.mockResolvedValue(problem(401));
        render(
            <AppProviders>
                <Me />
            </AppProviders>,
            { wrapper: routing.wrapper },
        );
        await waitFor(() => expect(screen.getByText("failed")).toBeTruthy());
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("reads /me again after a 403, so controls the person may no longer use go away", async () => {
        mocks.fetch.mockResolvedValueOnce(problem(403)).mockResolvedValue(problem(403));
        render(
            <AppProviders>
                <Me />
            </AppProviders>,
            { wrapper: routing.wrapper },
        );
        await waitFor(() => expect(mocks.fetch.mock.calls.length).toBeGreaterThanOrEqual(2));
        expect(String(mocks.fetch.mock.calls[0]?.[0])).toBe("/api/app/me");
    });

    it("moves focus to the page's title after a navigation", async () => {
        mocks.fetch.mockResolvedValue(problem(401));
        render(
            <AppProviders>
                <main>
                    <h1>Project</h1>
                </main>
            </AppProviders>,
            { wrapper: routing.wrapper },
        );
        expect(document.activeElement).toBe(document.body);
        await act(async () => routing.router.navigate({ href: "/settings" }));
        expect(document.activeElement?.textContent).toBe("Project");
        expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
    });
});
