import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), fromAction: vi.fn(), remove: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: { getState: () => ({ openConfirmDialog: mocks.confirm }) },
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromAction } }));
vi.mock("./object-storage-connection-edit-overlay", () => ({
    default: ({ open, target }: { open: boolean; target: { name: string } }) =>
        open ? <p>Editing {target.name}</p> : null,
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import { StorageConnectionsList } from "./object-storage-connections-list";

let api = createTestApi();
const R2_ACCOUNT = "a".repeat(32);

const connections = [
    {
        id: "s1",
        name: "R2 backups",
        bucketName: "acme-backups",
        endpoint: `https://${R2_ACCOUNT}.r2.cloudflarestorage.com`,
        roleArn: null,
    },
    { id: "s2", name: "MinIO", bucketName: "archive", endpoint: "minio.internal:9000", roleArn: null },
];

function openMenu(name: string) {
    fireEvent.keyDown(screen.getByRole("button", { name: `${name} options` }), { key: "ArrowDown" });
}

describe("StorageConnectionsList", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.deleteStorageConnection, ({ params }) => mocks.remove(params.connectionId));
        mocks.fromAction.mockImplementation((action: () => unknown) => Promise.resolve(action()));
    });
    afterEach(cleanup);

    it("shows Fastploy Backups as Fastploy's own storage, how full it is, and nothing to edit or delete", () => {
        render(
            <StorageConnectionsList
                connections={
                    [{ id: "m", name: "Fastploy Backups", managed: true, bucketName: "fp", endpoint: "x" }] as never
                }
                backupsUsage={{ usedBytes: 2 * 1024 ** 3, allowanceBytes: 10 * 1024 ** 3 }}
            />,
            { wrapper: api.wrapper },
        );
        expect(screen.getByText("Included · 10 GB per Server")).toBeTruthy();
        expect(document.querySelector(".st-usage")?.textContent).toBe("Used2 GB of 10 GB");
        expect(screen.getByRole("progressbar", { name: "Fastploy Backups used" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Fastploy Backups options" })).toBeNull();
    });

    it("shows what each Compute keeps in each storage, its WAL counted on Fastploy Backups", () => {
        render(
            <StorageConnectionsList
                connections={
                    [
                        { id: "m", name: "Fastploy Backups", managed: true, bucketName: "fp", endpoint: "x" },
                        ...connections,
                    ] as never
                }
                computeStorage={[
                    {
                        computeName: "eu",
                        storageConnectionId: null,
                        imagesBytes: 2 * 1024 ** 3,
                        walBytes: 300 * 1024 ** 2,
                    },
                    { computeName: "us", storageConnectionId: null, imagesBytes: 0, walBytes: 0 },
                    { computeName: "eu", storageConnectionId: "s2", imagesBytes: 0, walBytes: 5 * 1024 ** 2 },
                ]}
            />,
            { wrapper: api.wrapper },
        );
        expect(screen.getByText("eu: 2 GB of images, 300 MB of continuous backups")).toBeTruthy();
        expect(screen.getByText("us: Empty")).toBeTruthy();
        // One Compute's stands at the row's end, without its name.
        expect(screen.getByText("5 MB of continuous backups").parentElement?.className).toBe("st-kept");
    });

    it("shows who runs each storage and its bucket, the whole address on hover, even one that is not a URL", async () => {
        render(<StorageConnectionsList connections={connections as never} />, { wrapper: api.wrapper });
        expect(screen.getByText("Cloudflare R2 · acme-backups").title).toBe(
            `https://${R2_ACCOUNT}.r2.cloudflarestorage.com`,
        );
        expect(screen.getByText("minio.internal:9000 · archive").title).toBe("minio.internal:9000");
        openMenu("MinIO");
        fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
        await waitFor(() => expect(screen.getByText("Editing MinIO")).toBeTruthy());
    });

    it("says when a connection's key reaches the whole bucket, and not once a role scopes it", () => {
        const note = /Its key reaches the whole bucket/;
        const { unmount } = render(<StorageConnectionsList connections={connections as never} />, {
            wrapper: api.wrapper,
        });
        expect(screen.getAllByText(note)).toHaveLength(1);
        unmount();
        const scoped = connections.map((connection) => ({ ...connection, roleArn: "arn:aws:iam::1:role/fastploy" }));
        render(<StorageConnectionsList connections={scoped as never} />, { wrapper: api.wrapper });
        expect(screen.queryByText(note)).toBeNull();
    });

    it("deletes a connection only after confirmation, saying when Cloudflare kept its token", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        mocks.remove.mockResolvedValueOnce({ warning: "Delete the API token “Fastploy – acme-backups” yourself." });
        render(<StorageConnectionsList connections={connections as never} />, { wrapper: api.wrapper });
        for (let attempt = 0; attempt < 2; attempt++) {
            openMenu("R2 backups");
            fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
            await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(attempt + 1));
        }
        await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("s1"));
        expect(mocks.remove).toHaveBeenCalledTimes(1);
        const deleted = mocks.fromAction.mock.calls[0][1] as (result: { warning: string | null }) => string;
        expect(deleted({ warning: null })).toBe("Storage Connection deleted");
        expect(deleted({ warning: "Delete the token yourself." })).toBe(
            "Storage Connection deleted. Delete the token yourself.",
        );
    });

    it("shows five connections, then all of them on request", () => {
        const many = Array.from({ length: 11 }, (_, index) => ({
            ...connections[0],
            id: `s${index}`,
            name: `Connection ${index}`,
        }));
        render(<StorageConnectionsList connections={many as never} />, { wrapper: api.wrapper });
        expect(screen.getAllByText(/^Connection \d+$/)).toHaveLength(5);
        fireEvent.click(screen.getByRole("button", { name: "Show all 11 connections" }));
        expect(screen.getAllByText(/^Connection \d+$/)).toHaveLength(11);
        expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
    });
});
