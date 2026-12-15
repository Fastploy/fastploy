import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ createBucket: vi.fn(), save: vi.fn(), toast: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.toast } }));

import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { R2BucketDialog } from "./r2-bucket-dialog";

let api = createTestApi();

const accounts = [
    { id: "a1", name: "Northwind" },
    { id: "a2", name: "Fastploy" },
];

function open() {
    render(
        <R2BucketDialog accounts={accounts} suggestedBucket="acme-backups">
            <button type="button">Create R2 bucket</button>
        </R2BucketDialog>,
        { wrapper: api.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Create R2 bucket" }));
}

describe("R2BucketDialog", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.createR2Bucket, ({ body }) => mocks.createBucket(body));
        api.answer(appContracts.saveR2StorageConnection, ({ body }) => mocks.save(body));
    });
    afterEach(cleanup);

    it("checks the bucket name before asking Cloudflare", () => {
        open();
        fireEvent.change(screen.getByLabelText("Bucket name"), { target: { value: "Bad_Name" } });
        fireEvent.click(screen.getByRole("button", { name: "Create bucket" }));
        expect(screen.getByText("Use 3 to 63 lowercase letters, digits and hyphens.")).toBeTruthy();
        expect(mocks.createBucket).not.toHaveBeenCalled();
    });

    it("creates the bucket, then saves the connection from the pasted token", async () => {
        mocks.createBucket.mockResolvedValue({ keys: "paste" });
        mocks.save.mockReturnValueOnce(new ApiProblem(400, { detail: "That token cannot reach acme-backups." }));
        mocks.save.mockResolvedValueOnce(undefined);
        open();
        expect(screen.getByLabelText("Cloudflare account")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Create bucket" }));
        await waitFor(() => expect(screen.getByText("Add the bucket's key")).toBeTruthy());
        // The grant cannot create keys, so it says how to let it.
        expect(screen.getByText(/Reconnect Cloudflare to allow it, or paste a key/)).toBeTruthy();
        expect(await screen.findByRole("button", { name: "Reconnect Cloudflare" })).toBeTruthy();
        expect(mocks.createBucket).toHaveBeenCalledWith({ accountId: "a1", bucketName: "acme-backups" });
        expect(screen.getByRole("link", { name: /Open R2 API tokens in Cloudflare/ }).getAttribute("href")).toBe(
            "https://dash.cloudflare.com/a1/r2/api-tokens",
        );

        const add = screen.getByRole("button", { name: "Add Storage Connection" });
        expect((add as HTMLButtonElement).disabled).toBe(true);
        fireEvent.change(screen.getByLabelText("Token value"), { target: { value: "t".repeat(40) } });
        fireEvent.click(add);
        await waitFor(() => expect(screen.getByText("That token cannot reach acme-backups.")).toBeTruthy());
        fireEvent.click(add);
        await waitFor(() => expect(mocks.toast).toHaveBeenCalled());
        expect(mocks.save).toHaveBeenLastCalledWith({
            accountId: "a1",
            bucketName: "acme-backups",
            name: "R2 acme-backups",
            token: "t".repeat(40),
        });
    });

    it("lets Fastploy create the bucket's key, and turns to a pasted one when Cloudflare refuses", async () => {
        mocks.createBucket.mockResolvedValue({ keys: "create" });
        mocks.save.mockReturnValueOnce(
            new ApiProblem(400, {
                detail: "Fastploy could not create the bucket's key. Paste one instead. Cloudflare request failed (HTTP 403, code 9109): Unauthorized",
            }),
        );
        mocks.save.mockResolvedValueOnce(undefined);
        open();
        fireEvent.click(screen.getByRole("button", { name: "Create bucket" }));
        await waitFor(() => expect(screen.getByText("Fastploy – acme-backups")).toBeTruthy());
        expect(screen.queryByLabelText("Token value")).toBeNull();
        expect(screen.queryByRole("button", { name: "Reconnect Cloudflare" })).toBeNull();
        const add = screen.getByRole("button", { name: "Add Storage Connection" });
        fireEvent.click(add);
        await waitFor(() => expect(screen.getByText(/HTTP 403, code 9109/)).toBeTruthy());
        expect(mocks.save).toHaveBeenLastCalledWith({
            accountId: "a1",
            bucketName: "acme-backups",
            name: "R2 acme-backups",
        });

        // Cloudflare's refusal stays in view while the dialog turns to a pasted key.
        expect(screen.getByLabelText("Token value")).toBeTruthy();
        fireEvent.change(screen.getByLabelText("Token value"), { target: { value: "p".repeat(40) } });
        fireEvent.click(screen.getByRole("button", { name: "Add Storage Connection" }));
        await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Storage Connection added"));
        expect(mocks.save).toHaveBeenLastCalledWith({
            accountId: "a1",
            bucketName: "acme-backups",
            name: "R2 acme-backups",
            token: "p".repeat(40),
        });
    });

    it("lets the person paste a token of their own instead of the one Fastploy would create", async () => {
        mocks.createBucket.mockResolvedValue({ keys: "create" });
        open();
        fireEvent.click(screen.getByRole("button", { name: "Create bucket" }));
        fireEvent.click(await screen.findByRole("button", { name: "Paste a token of your own instead" }));
        expect(screen.getByLabelText("Token value")).toBeTruthy();
    });
});
