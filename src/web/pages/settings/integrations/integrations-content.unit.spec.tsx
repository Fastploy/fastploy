import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("./github-installations-card", () => ({ default: () => <p>GitHub card</p> }));
vi.mock("./cloudflare-card", () => ({
    default: () => <p>Cloudflare card</p>,
    CloudflareCardLoading: () => <p>Cloudflare loading</p>,
}));
vi.mock("./zeeli-vault-card", () => ({
    default: () => <p>Zeeli Vault card</p>,
    ZeeliVaultCardLoading: () => <p>Zeeli Vault loading</p>,
}));
vi.mock("./git-connections/git-connection-dialog", () => ({
    GitConnectionDialog: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("./git-connections/git-connections-list", () => ({ GitConnectionsList: () => <p>Git list</p> }));
vi.mock("./registries/registry-connection-dialog", () => ({
    RegistryConnectionDialog: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("./registries/registry-connections-list", () => ({
    RegistryConnectionsList: () => <p>Registry list</p>,
}));
vi.mock("./storage-connections/object-storage-connection-edit-overlay", () => ({
    default: ({ children, open }: { children?: React.ReactNode; open?: boolean }) => (
        <>
            {children}
            {open && <p>Storage dialog</p>}
        </>
    ),
}));
vi.mock("./storage-connections/object-storage-connections-list", () => ({
    StorageConnectionsList: () => <p>Storage list</p>,
}));
vi.mock("./storage-connections/r2-bucket-dialog", () => ({
    R2BucketDialog: ({ open, suggestedBucket }: { open: boolean; suggestedBucket: string }) =>
        open ? <p>R2 dialog for {suggestedBucket}</p> : null,
}));

import type { ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import IntegrationsContent from "./integrations-content";

const connection = {
    id: "connection-1",
    accounts: [{ id: "a1", name: "Northwind" }],
    domains: [],
    connectedBy: null,
    connectedAt: "2026-09-29T10:00:00.000Z",
    problem: null,
    reconnect: false,
    missingScopes: [],
    scopesUnknown: false,
};

/** The router's wrapper with tooltips, as the app's root gives them. */
const withTooltips =
    (Routing: (props: { children: ReactNode }) => ReactNode) =>
    ({ children }: { children: ReactNode }) => (
        <Routing>
            <TooltipProvider>{children}</TooltipProvider>
        </Routing>
    );

/** Renders with every service answered, unless `overrides` says otherwise. */
async function show(overrides: Partial<Parameters<typeof IntegrationsContent>[0]> = {}, search = "") {
    await act(async () => {
        render(
            <IntegrationsContent
                backupBucket="acme-backups"
                cloudflare={{ available: true, connections: [] }}
                cloudflareAvailable
                githubConfigured
                githubInstallations={[]}
                gitConnections={[]}
                registryConnections={[]}
                storageConnections={[]}
                computeStorage={[]}
                zeeliVault={null}
                {...overrides}
            />,
            { wrapper: withTooltips(createTestRouter(`/settings/integrations${search}`).wrapper) },
        );
    });
}

describe("IntegrationsContent", () => {
    afterEach(cleanup);

    it("offers an R2 bucket only while Cloudflare is connected and usable", async () => {
        const openAdd = async () =>
            fireEvent.keyDown(await screen.findByRole("button", { name: "Add Storage Connection" }), {
                key: "ArrowDown",
            });
        await show();
        await openAdd();
        expect(screen.queryByRole("menuitem")).toBeNull();
        cleanup();
        await show({
            cloudflare: {
                available: true,
                connections: [{ ...connection, problem: "Revoked.", reconnect: true }],
            },
        });
        await openAdd();
        expect(screen.queryByRole("menuitem")).toBeNull();
        cleanup();

        await show({ cloudflare: { available: true, connections: [connection] } });
        expect(screen.getByText("Cloudflare card")).toBeTruthy();
        await openAdd();
        fireEvent.click(screen.getByRole("menuitem", { name: /Create R2 bucket/ }));
        await waitFor(() => expect(screen.getByText("R2 dialog for acme-backups")).toBeTruthy());
        await openAdd();
        fireEvent.click(screen.getByRole("menuitem", { name: /Other S3-compatible storage/ }));
        await waitFor(() => expect(screen.getByText("Storage dialog")).toBeTruthy());
        expect(screen.queryByText(/R2 dialog/)).toBeNull();
    });

    it("says how a Cloudflare, GitHub or Zeeli Vault connection attempt failed, and nothing when it worked", async () => {
        await show({}, "?cloudflare=expired&github=other-organization&zeeliVault=forbidden");
        expect(screen.getByText("Zeeli Vault card")).toBeTruthy();
        expect(screen.getByText("The connection request expired. Connect Cloudflare again.")).toBeTruthy();
        expect(
            screen.getByText(
                "That GitHub account is connected to another Fastploy Organization. Remove it there first.",
            ),
        ).toBeTruthy();
        expect(screen.getByText("Only owners and admins can connect Zeeli Vault.")).toBeTruthy();
        cleanup();
        await show({}, "?cloudflare=connected&github=connected&zeeliVault=connected");
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("dismisses a connection attempt's outcome, leaving the others", async () => {
        await show({}, "?cloudflare=expired&zeeliVault=forbidden");
        expect(screen.getAllByRole("button", { name: "Dismiss" })).toHaveLength(2);
        fireEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0] as HTMLElement);
        await waitFor(() =>
            expect(screen.queryByText("The connection request expired. Connect Cloudflare again.")).toBeNull(),
        );
        expect(screen.getByText("Only owners and admins can connect Zeeli Vault.")).toBeTruthy();
    });

    it("renders every other card while Cloudflare has not answered, and no Cloudflare card without a client", async () => {
        await show({ cloudflare: undefined });
        expect(screen.getByText("Cloudflare loading")).toBeTruthy();
        expect(screen.getByText("Zeeli Vault card")).toBeTruthy();
        expect(screen.getByText("GitHub card")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Add Storage Connection" })).toBeTruthy();
        cleanup();
        await show({ cloudflareAvailable: false });
        expect(screen.queryByText("Cloudflare loading")).toBeNull();
        await waitFor(() => expect(screen.queryByText("Cloudflare card")).toBeNull());
    });

    it("lists saved connections under their cards", async () => {
        const row = { id: "x", name: "x" };
        await show({
            gitConnections: [row] as never,
            registryConnections: [row] as never,
            storageConnections: [row] as never,
        });
        expect(screen.getByText("Git list")).toBeTruthy();
        expect(screen.getByText("Registry list")).toBeTruthy();
        expect(screen.getByText("Storage list")).toBeTruthy();
    });

    it("renders every other card while Zeeli Vault has not answered", async () => {
        await show({ zeeliVault: undefined });
        expect(screen.getByText("Zeeli Vault loading")).toBeTruthy();
        expect(screen.getByText("Cloudflare card")).toBeTruthy();
        expect(screen.getByText("GitHub card")).toBeTruthy();
    });
});
