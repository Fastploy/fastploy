import { cleanup, fireEvent, render as renderDom, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";

const mocks = vi.hoisted(() => ({
    verify: vi.fn(),
    erase: vi.fn(),
    reason: vi.fn(),
    ban: vi.fn(),
    revoke: vi.fn(),
    resetTwoFactor: vi.fn(),
    setVerified: vi.fn(),
    sendReset: vi.fn(),
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (selector: (state: { openInputDialog: typeof mocks.reason }) => unknown) =>
        selector({ openInputDialog: mocks.reason }),
}));
vi.mock("../../../use-operator-step-up", () => ({ useOperatorStepUp: () => mocks.verify }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: async (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { UserManagement } from "./user-management";

type Sent = { params: Record<string, string>; body: Record<string, unknown> };
/** Each account route hands what it received to its mock, in the order the account handlers take it. */
function answerAccountRoutes(api: ReturnType<typeof createTestApi>) {
    const done = async (result: unknown) => ((await result) as object | undefined) ?? {};
    api.answer(appContracts.deleteUserAccount, ({ params, body }: Sent) =>
        done(mocks.erase(params.userId, body.confirmationEmail, body.reason)),
    );
    api.answer(appContracts.setUserBan, ({ params, body }: Sent) =>
        done(mocks.ban(params.userId, body.banned, body.reason)),
    );
    api.answer(appContracts.revokeUserSessions, async ({ params, body }: Sent) => {
        await mocks.revoke(params.userId, body.reason);
        return { count: 2 };
    });
    api.answer(appContracts.resetUserTwoFactor, ({ params, body }: Sent) =>
        done(mocks.resetTwoFactor(params.userId, body.reason)),
    );
    api.answer(appContracts.setUserEmailVerified, ({ params, body }: Sent) =>
        done(mocks.setVerified(params.userId, body.verified, body.reason)),
    );
    api.answer(appContracts.sendUserPasswordReset, ({ params, body }: Sent) =>
        done(mocks.sendReset(params.userId, body.reason)),
    );
}

let routing = createTestRouter("/operator/users/user-1");
const render = (ui: ReactElement) => {
    const api = createTestApi();
    answerAccountRoutes(api);
    routing = createTestRouter("/operator/users/user-1");
    const Routing = routing.wrapper;
    return renderDom(ui, {
        wrapper: ({ children }) => (
            <Routing>
                <api.wrapper>{children}</api.wrapper>
            </Routing>
        ),
    });
};

const user = {
    id: "user",
    email: "owner@example.com",
    banned: false,
    emailVerified: true,
    twoFactorEnabled: true,
    sessions: 2,
};
const REASON = "Requested account change";
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

beforeEach(() => {
    vi.resetAllMocks();
    mocks.verify.mockResolvedValue(true);
});
afterEach(cleanup);

describe("deleting an account", () => {
    beforeEach(() => {
        // First the typed email, then the audit reason.
        mocks.reason.mockResolvedValueOnce(user.email).mockResolvedValueOnce(REASON);
    });

    it("asks for the email, then a reason and 2FA, and leaves for the user list", async () => {
        const completion = Promise.withResolvers<{ status: "success" }>();
        mocks.erase.mockReturnValue(completion.promise);
        render(<UserManagement user={user} canManage isOwner isSelf={false} />);
        fireEvent.click(button("Delete account"));
        await waitFor(() => expect(mocks.erase).toHaveBeenCalledWith("user", user.email, REASON));
        expect(mocks.reason).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                title: `Delete ${user.email}?`,
                confirmationValue: user.email,
                destructive: true,
            }),
        );
        expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(mocks.erase.mock.invocationCallOrder[0]);
        expect(button("Sign out").disabled).toBe(true);
        completion.resolve({ status: "success" });
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/operator/users" })),
        );
        expect(button("Sign out").disabled).toBe(false);
    });

    it("stops when the email is not confirmed, the reason is cancelled or 2FA fails", async () => {
        mocks.reason.mockReset().mockResolvedValueOnce(undefined);
        render(<UserManagement user={user} canManage isOwner isSelf={false} />);
        fireEvent.click(button("Delete account"));
        await waitFor(() => expect(mocks.reason).toHaveBeenCalledOnce());

        mocks.reason.mockResolvedValueOnce(user.email).mockResolvedValueOnce(undefined);
        fireEvent.click(button("Delete account"));
        await waitFor(() => expect(mocks.reason).toHaveBeenCalledTimes(3));

        mocks.verify.mockResolvedValueOnce(false);
        mocks.reason.mockResolvedValueOnce(user.email).mockResolvedValueOnce(REASON);
        fireEvent.click(button("Delete account"));
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
        expect(mocks.erase).not.toHaveBeenCalled();
    });

    it("is for owners only", () => {
        render(<UserManagement user={user} canManage isOwner={false} isSelf={false} />);
        expect(screen.queryByRole("button", { name: "Delete account" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Reset 2FA" })).toBeNull();
        expect(button("Sign out")).toBeTruthy();
    });
});

it.each([
    { banned: false, label: "Suspend", title: `Suspend ${user.email}?`, next: true },
    { banned: true, label: "Restore", title: `Restore ${user.email}?`, next: false },
])("keeps confirmation and action aligned for $label", async ({ banned, label, title, next }) => {
    mocks.reason.mockResolvedValue(REASON);
    mocks.ban.mockResolvedValue({ status: "success" });
    render(<UserManagement user={{ ...user, banned }} canManage isOwner={false} isSelf={false} />);
    fireEvent.click(button(label));
    await waitFor(() => expect(mocks.ban).toHaveBeenCalledWith("user", next, REASON));
    expect(mocks.reason).toHaveBeenCalledWith(
        expect.objectContaining({ title, destructive: next, fieldName: "Reason for the audit log" }),
    );
});

it.each([
    { emailVerified: false, label: "Mark verified", title: `Mark ${user.email} verified?`, next: true },
    { emailVerified: true, label: "Mark unverified", title: `Mark ${user.email} unverified?`, next: false },
])("records a reason before changing email verification with $label", async ({ emailVerified, label, title, next }) => {
    mocks.reason.mockResolvedValue(REASON);
    mocks.setVerified.mockResolvedValue({ status: "success" });
    render(<UserManagement user={{ ...user, emailVerified }} canManage isOwner isSelf={false} />);
    fireEvent.click(button(label));
    await waitFor(() => expect(mocks.setVerified).toHaveBeenCalledWith("user", next, REASON));
    expect(mocks.reason).toHaveBeenCalledWith(expect.objectContaining({ title, okButton: label }));
});

it.each([
    { label: "Sign out", action: "revoke" as const, title: `Sign ${user.email} out everywhere?` },
    { label: "Send link", action: "sendReset" as const, title: `Email ${user.email} a password reset link?` },
    { label: "Reset 2FA", action: "resetTwoFactor" as const, title: `Reset two-factor for ${user.email}?` },
])("$label after a reason and 2FA", async ({ label, action, title }) => {
    mocks.reason.mockResolvedValue(REASON);
    mocks[action].mockResolvedValue({ status: "success" });
    render(<UserManagement user={user} canManage isOwner isSelf={false} />);
    fireEvent.click(button(label));
    await waitFor(() => expect(mocks[action]).toHaveBeenCalledWith("user", REASON));
    expect(mocks.reason).toHaveBeenCalledWith(expect.objectContaining({ title }));
    expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(mocks[action].mock.invocationCallOrder[0]);
});

it("changes nothing without a reason", async () => {
    mocks.reason.mockResolvedValue(undefined);
    render(<UserManagement user={user} canManage isOwner isSelf={false} />);
    fireEvent.click(button("Send link"));
    fireEvent.click(button("Mark unverified"));
    await waitFor(() => expect(mocks.reason).toHaveBeenCalledTimes(2));
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.sendReset).not.toHaveBeenCalled();
    expect(mocks.setVerified).not.toHaveBeenCalled();
});

it("says why an action can't run: your own account, no sessions, two-factor off", () => {
    render(<UserManagement user={user} canManage isOwner isSelf />);
    expect(screen.getByText(/This is your own account/)).toBeTruthy();
    expect(button("Send link").disabled).toBe(true);
    expect(button("Delete account").disabled).toBe(true);
    cleanup();

    render(
        <UserManagement user={{ ...user, sessions: 0, twoFactorEnabled: false }} canManage isOwner isSelf={false} />,
    );
    expect(screen.getByText("No active sessions.")).toBeTruthy();
    expect(screen.getByText("Two-factor is off.")).toBeTruthy();
    expect(button("Sign out").disabled).toBe(true);
    expect(button("Reset 2FA").disabled).toBe(true);
    expect(button("Send link").disabled).toBe(false);
    expect(screen.queryByText(/This is your own account/)).toBeNull();
});
