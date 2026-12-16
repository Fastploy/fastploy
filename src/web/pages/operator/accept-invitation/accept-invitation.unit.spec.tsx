import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ token: vi.fn(), signOut: vi.fn() }));
vi.mock("@/web/lib/hooks/use-fragment-token", () => ({ useFragmentToken: mocks.token }));
vi.mock("@/web/lib/auth-client", () => ({ authClient: { signOut: mocks.signOut } }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("@/web/components/custom/switch-account-button", () => ({
    SwitchAccountButton: ({ returnTo, fragment }: { returnTo: string; fragment?: string }) => (
        <p>
            switch to {returnTo}#{fragment}
        </p>
    ),
}));

import { operatorMe, renderConsole } from "@/__tests__/operator-console-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import AcceptButton from "./accept-button";
import PlatformInvitationPage from "./page";

/** A one-time token as invitation links carry it. */
const TOKEN = "t".repeat(43);
const me = { ...operatorMe({ platformRole: null }), user: { ...operatorMe().user, email: "ada@example.com" } };
let routing = createTestRouter("/operator/accept-invitation");
const render = (ui: React.ReactElement, accept: unknown = {}) => {
    routing = createTestRouter("/operator/accept-invitation");
    const Routing = routing.wrapper;
    return renderConsole(<Routing>{ui}</Routing>, {
        me,
        answer: (api) => api.answer(appContracts.acceptPlatformInvitation, accept),
    });
};
const accepted = (api: ReturnType<typeof render>["api"]) =>
    api.calls.filter(({ contract }) => contract === appContracts.acceptPlatformInvitation).map(({ body }) => body);

describe("Platform invitation page", () => {
    it("says who is signed in and what accepting does", async () => {
        mocks.token.mockReturnValue("token-1");
        render(<PlatformInvitationPage />);
        expect(
            await screen.findByText(
                (_, node) =>
                    node?.className === "pb-lede" &&
                    node.textContent ===
                        "Signed in as ada@example.com. Only the invited email can accept, and accepting signs out your other sessions.",
            ),
        ).toBeTruthy();
    });
});

describe("AcceptButton", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(cleanup);

    it("keeps this session signed in and opens the operator console once accepted", async () => {
        mocks.token.mockReturnValue(TOKEN);
        const { api } = render(<AcceptButton />);
        fireEvent.click(screen.getByRole("button", { name: "Accept invitation" }));
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/operator" })),
        );
        expect(accepted(api)).toEqual([{ token: TOKEN }]);
        expect(mocks.signOut).not.toHaveBeenCalled();
    });

    it("offers switching to the invited account, with the token kept", () => {
        mocks.token.mockReturnValue("token-1");
        render(<AcceptButton />);
        expect(screen.getByText("switch to /operator/accept-invitation#token=token-1")).toBeTruthy();
    });

    it("stays on the page when accepting fails", async () => {
        mocks.token.mockReturnValue("token-1");
        render(<AcceptButton />, new ApiProblem(400, { detail: "Sign in with the invited email address." }));
        fireEvent.click(screen.getByRole("button", { name: "Accept invitation" }));
        await waitFor(() => expect(screen.getByRole("button", { name: "Accept invitation" })).toBeTruthy());
        expect(routing.navigate).not.toHaveBeenCalled();
    });

    it("says an incomplete link needs replacing", () => {
        mocks.token.mockReturnValue("");
        render(<AcceptButton />);
        expect(screen.getByText("This invitation link is incomplete. Ask for a new one.")).toBeTruthy();
    });
});
