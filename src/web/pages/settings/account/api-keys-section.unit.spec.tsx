import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: (run: () => unknown) => run() } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useDialog: (select: (state: object) => unknown) => select({ openDialog: vi.fn() }),
    useInputDialog: (select: (state: object) => unknown) => select({ openInputDialog: mocks.ask }),
}));

import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import type { RestApiKeyMetadata } from "@/shared/model/rest-api-key.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import ApiKeysSection from "./api-keys-section";

const key = {
    id: "key-1",
    name: "CI deploy",
    role: "DEPLOY",
    projectIds: [],
    environmentIds: [],
    source: "USER",
    createdAt: new Date(0),
    expiresAt: null,
    lastUsedAt: null,
    lastUserAgent: null,
} as unknown as RestApiKeyMetadata;

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

const Routing = createTestRouter().wrapper;
function renderCard(children: ReactNode, api = createTestApi()) {
    return {
        api,
        ...render(
            <Routing>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </Routing>,
        ),
    };
}

it("deletes a key only after its name is entered, then reads the keys again", async () => {
    mocks.ask.mockResolvedValueOnce(undefined);
    const { api } = renderCard(<ApiKeysSection apiKeys={[key]} projects={[]} />);
    api.answer(appContracts.deleteApiKey, undefined);
    const stale = vi.spyOn(api.queryClient, "invalidateQueries");
    const remove = screen.getByRole("button", { name: "Delete API key CI deploy" });

    fireEvent.click(remove);
    await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    expect(mocks.ask).toHaveBeenCalledWith(
        expect.objectContaining({
            title: "Delete CI deploy?",
            confirmationValue: "CI deploy",
            destructive: true,
            description: "Anything using this key stops working right away.",
            okButton: "Delete key",
        }),
    );
    expect(api.calls).toHaveLength(0);

    mocks.ask.mockResolvedValueOnce("CI deploy");
    fireEvent.click(remove);
    await waitFor(() =>
        expect(api.calls).toEqual([
            expect.objectContaining({
                contract: appContracts.deleteApiKey,
                params: { keyId: "key-1" },
                query: { confirmationName: "CI deploy" },
            }),
        ]),
    );
    await waitFor(() => expect(stale).toHaveBeenCalledWith({ queryKey: keys.prefix(appContracts.listApiKeys) }));
});

it("names the role like the create dialog, and puts the last client in a tooltip", () => {
    renderCard(
        <ApiKeysSection
            apiKeys={[
                key,
                {
                    ...key,
                    id: "key-2",
                    name: "Agent",
                    lastUsedAt: new Date(0),
                    lastUserAgent: "fastploy-cli/0.18.0",
                    expiresAt: new Date("2030-01-02T00:00:00Z"),
                },
            ]}
            projects={[]}
        />,
    );
    // Each key says what it reaches and when it was made.
    expect(screen.getAllByText("Deploy only, all Projects · Created 1 Jan 1970")).toHaveLength(2);
    const [, first, second] = screen.getAllByRole("row");
    expect(first.textContent).toContain("Never");
    // The client shows on hover of when the key was last used, never in the row itself.
    const used = screen.getByRole("button", { name: "Last used by fastploy-cli/0.18.0" });
    expect(second.contains(used)).toBe(true);
    expect(used.querySelector("time")?.getAttribute("title")).toBe("1 Jan 1970, 00:00 UTC");
    expect(screen.queryByText(/fastploy-cli/)).toBeNull();
    expect(second.textContent).toContain("2 Jan 2030");
});

it("shows an empty state without keys", () => {
    renderCard(<ApiKeysSection apiKeys={[]} projects={[]} />);
    expect(screen.getByText("No API keys yet")).toBeTruthy();
});
