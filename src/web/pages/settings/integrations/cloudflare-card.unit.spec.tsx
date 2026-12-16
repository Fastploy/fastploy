import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
    run: vi.fn(),
    fromAction: vi.fn(),
    confirm: vi.fn(),
    disconnect: vi.fn(),
    disconnectAccount: vi.fn(),
    assign: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromAction } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: { getState: () => ({ openConfirmDialog: mocks.confirm }) },
}));

import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { CloudflareConnectionView } from "@/shared/model/cloudflare.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import CloudflareCard, { CloudflareCardLoading } from "./cloudflare-card";

let api = createTestApi();
const show = (view: CloudflareConnectionView) =>
    render(
        <api.wrapper>
            <TooltipProvider>
                <CloudflareCard view={view} />
            </TooltipProvider>
        </api.wrapper>,
    );

const connection = {
    id: "connection-1",
    accounts: [
        { id: "a1", name: "Northwind" },
        { id: "a2", name: "Fastploy" },
    ],
    domains: [],
    connectedBy: "Alex",
    connectedAt: "2026-09-29T10:00:00.000Z",
    problem: null,
    reconnect: false,
    missingScopes: [],
    scopesUnknown: false,
};
const otherLogin = {
    ...connection,
    id: "connection-2",
    accounts: [{ id: "b1", name: "Side project" }],
    connectedBy: null,
};

/** Opens the dialog of Cloudflare's logins and accounts. */
const configure = () => fireEvent.click(screen.getByRole("button", { name: "Configure Cloudflare" }));
/** The service row's state line, beside the Cloudflare mark. */
const state = () => document.querySelector("[data-service='Cloudflare'] .stack-2 > span:last-child")?.textContent;

describe("CloudflareCard", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.startCloudflareConnect, async () => ({ url: await mocks.run() }));
        api.answer(appContracts.disconnectCloudflare, ({ body }) => {
            const { connectionId, accountId } = body as { connectionId: string; accountId?: string };
            return accountId ? mocks.disconnectAccount(connectionId, accountId) : mocks.disconnect(connectionId);
        });
        vi.stubGlobal("location", Object.assign(new URL("http://localhost/"), { assign: mocks.assign }));
        mocks.fromAction.mockImplementation((action: () => unknown) => Promise.resolve(action()));
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("stays hidden on a platform without a Cloudflare OAuth client", () => {
        const { container } = show({ available: false, connections: [] });
        expect(container.textContent).toBe("");
    });

    it("sends the user to Cloudflare's consent page to connect", async () => {
        mocks.run.mockResolvedValue("https://dash.cloudflare.test/consent");
        show({ available: true, connections: [] });
        expect(state()).toContain("Manage DNS for your domains");
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("https://dash.cloudflare.test/consent"));
    });

    it("lists every login's accounts, and disconnects one account only after confirmation", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        show({ available: true, connections: [connection, otherLogin] });
        expect(state()).toBe("ConnectedNorthwindFastploySide project");
        configure();
        const dialog = within(screen.getByRole("dialog", { name: "Cloudflare" }));
        expect(dialog.getByText("Northwind")).toBeTruthy();
        expect(dialog.getByText("Side project")).toBeTruthy();
        expect(screen.getAllByText(/^Connected on .+ by Alex$/)).toHaveLength(2);
        expect(screen.getByRole("button", { name: "Add Cloudflare account" })).toBeTruthy();
        const disconnect = () => {
            fireEvent.keyDown(screen.getByRole("button", { name: "Fastploy options" }), { key: "ArrowDown" });
            fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
        };
        disconnect();
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
        expect(mocks.confirm.mock.calls[0][0].title).toBe("Disconnect Fastploy?");
        expect(mocks.disconnectAccount).not.toHaveBeenCalled();
        disconnect();
        await waitFor(() => expect(mocks.disconnectAccount).toHaveBeenCalledWith("connection-1", "a2"));
    });

    it("says once per login what its grant leaves out, and reconnects it to ask Cloudflare again", async () => {
        mocks.run.mockResolvedValue("https://dash.cloudflare.test/consent");
        show({
            available: true,
            connections: [{ ...connection, missingScopes: ["cache.purge", "analytics.read"] }, otherLogin],
        });
        configure();
        expect(
            screen.getAllByText(
                "Reconnect Cloudflare to allow purging the cache on deploy and showing traffic analytics.",
            ),
        ).toHaveLength(1);
        fireEvent.click(await screen.findByRole("button", { name: "Reconnect Cloudflare" }));
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("https://dash.cloudflare.test/consent"));
    });

    it("says when Cloudflare did not say which permissions it granted", async () => {
        show({
            available: true,
            connections: [{ ...connection, missingScopes: ["cache.purge"], scopesUnknown: true }],
        });
        configure();
        expect(
            screen.getByText(
                "Cloudflare did not say which permissions it granted, so Fastploy uses none of the optional ones. Reconnect Cloudflare to try again.",
            ),
        ).toBeTruthy();
    });

    it("says why a login cannot be used, connects it again, or disconnects it", async () => {
        mocks.run.mockResolvedValue("https://dash.cloudflare.test/consent");
        mocks.confirm.mockResolvedValueOnce(true);
        show({
            available: true,
            connections: [{ ...connection, accounts: [], problem: "Access was revoked.", reconnect: true }],
        });
        expect(screen.getByText("Needs attention")).toBeTruthy();
        configure();
        expect(screen.getByText("Access was revoked.")).toBeTruthy();
        fireEvent.keyDown(screen.getByRole("button", { name: "Cloudflare login by Alex options" }), {
            key: "ArrowDown",
        });
        fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
        await waitFor(() => expect(mocks.disconnect).toHaveBeenCalledWith("connection-1"));
        fireEvent.click(screen.getByRole("button", { name: "Connect again" }));
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("https://dash.cloudflare.test/consent"));
    });

    it("names a refused login by its accounts and domains, so the right one is connected again", async () => {
        show({
            available: true,
            connections: [
                {
                    ...connection,
                    accounts: [
                        { id: "a1", name: "Northwind" },
                        { id: "a9", name: "" },
                    ],
                    domains: ["a.com", "b.com", "c.com", "d.com"],
                    problem: "Cloudflare no longer accepts this connection.",
                    reconnect: true,
                },
                { ...otherLogin, domains: ["side.dev"], problem: "Revoked.", reconnect: true },
            ],
        });
        configure();
        // An account Cloudflare never named here shows its ID.
        expect(screen.getByText("Northwind, a9")).toBeTruthy();
        expect(screen.getByText("DNS for a.com, b.com, c.com and 1 more")).toBeTruthy();
        expect(screen.getByText("Side project")).toBeTruthy();
        expect(screen.getByText("DNS for side.dev")).toBeTruthy();
        fireEvent.focus(screen.getAllByRole("button", { name: "Connect again" })[0]);
        expect((await screen.findAllByText(/with the login that owns these accounts/)).length).toBeGreaterThan(0);
    });

    it("says Cloudflare did not answer without asking to reconnect a connection that still stands", () => {
        const problem = "Cloudflare did not answer just now (HTTP 502). The connection still stands.";
        show({ available: true, connections: [{ ...connection, accounts: [], problem }] });
        expect(state()).toBe("Checking later");
        configure();
        expect(screen.getAllByText("Checking later")).toHaveLength(2);
        expect(screen.getByText(problem)).toBeTruthy();

        expect(screen.queryByText("Needs attention")).toBeNull();
    });

    it("shows the card while Cloudflare answers", () => {
        render(<CloudflareCardLoading />);
        expect(screen.getByText("Cloudflare")).toBeTruthy();
        expect(screen.getByText("Checking…")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("leaves out who connected a login when no member is known", () => {
        show({ available: true, connections: [{ ...otherLogin, accounts: [{ id: "b1", name: "One" }] }] });
        expect(state()).toBe("ConnectedOne");
        configure();
        expect(screen.getByText(/^Connected on /)).toBeTruthy();
    });
});
