import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), fromAction: vi.fn(), remove: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: { getState: () => ({ openConfirmDialog: mocks.confirm }) },
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromAction } }));
vi.mock("./registry-connection-dialog", () => ({
    RegistryConnectionDialog: ({ open, connection }: { open: boolean; connection: { name: string } }) =>
        open ? <p>Editing {connection.name}</p> : null,
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import { RegistryConnectionsList } from "./registry-connections-list";

let api = createTestApi();

const connections = [
    { id: "g1", name: "Work GitHub", provider: "GHCR", registryHost: "ghcr.io" },
    { id: "g2", name: "Forgejo", provider: "GENERIC", registryHost: "registry.example.com" },
];

function openMenu(name: string) {
    fireEvent.keyDown(screen.getByRole("button", { name: `${name} options` }), { key: "ArrowDown" });
}

describe("RegistryConnectionsList", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.deleteRegistryConnection, ({ params }) => mocks.remove(params.connectionId));
        mocks.fromAction.mockImplementation((action: () => unknown) => Promise.resolve(action()));
    });
    afterEach(cleanup);

    it("names each connection's provider and host, and edits one from its menu", async () => {
        render(<RegistryConnectionsList connections={connections as never} />, { wrapper: api.wrapper });
        expect(screen.getByText("GitHub Container Registry · ghcr.io")).toBeTruthy();
        expect(screen.getByText("Other registry · registry.example.com")).toBeTruthy();
        openMenu("Forgejo");
        fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
        await waitFor(() => expect(screen.getByText("Editing Forgejo")).toBeTruthy());
    });

    it("deletes a connection only after confirmation", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(<RegistryConnectionsList connections={connections as never} />, { wrapper: api.wrapper });
        for (let attempt = 0; attempt < 2; attempt++) {
            openMenu("Work GitHub");
            fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
            await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(attempt + 1));
        }
        await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(1));
        expect(mocks.remove).toHaveBeenCalledWith("g1");
    });

    it("shows five connections, then all of them on request", () => {
        const many = Array.from({ length: 11 }, (_, index) => ({
            ...connections[0],
            id: `r${index}`,
            name: `Connection ${index}`,
        }));
        render(<RegistryConnectionsList connections={many as never} />, { wrapper: api.wrapper });
        expect(screen.getAllByText(/^Connection \d+$/)).toHaveLength(5);
        fireEvent.click(screen.getByRole("button", { name: "Show all 11 registries" }));
        expect(screen.getAllByText(/^Connection \d+$/)).toHaveLength(11);
        expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
    });
});
