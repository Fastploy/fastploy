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
import RestApiKeysCard from "./rest-api-keys-card";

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
                <api.wrapper>{children}</api.wrapper>
            </Routing>,
        ),
    };
}

it("deletes a key only after its name is entered, then reads the keys again", async () => {
    mocks.ask.mockResolvedValueOnce(undefined);
    const { api } = renderCard(<RestApiKeysCard apiKeys={[key]} projects={[]} />);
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
        <TooltipProvider>
            <RestApiKeysCard
                apiKeys={[
                    key,
                    {
                        ...key,
                        id: "key-2",
                        name: "Agent",
                        lastUsedAt: new Date(0),
                        lastUserAgent: "fastploy-cli/0.18.0",
                    },
                ]}
                projects={[]}
            />
        </TooltipProvider>,
    );
    expect(screen.getAllByText("Deploy only, all Projects")).toHaveLength(2);
    const lines = screen.getAllByText(
        (_, element) => element?.tagName === "P" && /used/.test(element.textContent ?? ""),
    );
    expect(lines.map(({ textContent }) => textContent)).toEqual([
        expect.stringMatching(/^Never used · Created \d+ years ago$/),
        expect.stringMatching(/^Last used \d+ years ago · Created /),
    ]);
    // When it was last used shows on hover, in full.
    expect(lines[1].querySelector("time")?.getAttribute("title")).toBe("1 Jan 1970, 00:00 UTC");
    expect(screen.queryByText(/fastploy-cli/)).toBeNull();
    // Only the words open the client's tooltip, so the time's own title never shows beside it.
    expect(screen.getByText("Last used").contains(lines[1].querySelector("time"))).toBe(false);
});

it("shows an empty state without keys", () => {
    renderCard(<RestApiKeysCard apiKeys={[]} projects={[]} />);
    expect(screen.getByText("No API keys yet")).toBeTruthy();
});
