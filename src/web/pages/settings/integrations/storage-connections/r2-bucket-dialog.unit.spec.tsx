import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ createBucket: vi.fn(), save: vi.fn(), toast: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.toast } }));

import { createTestApi } from "@/__tests__/api-test-client";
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
        mocks.createBucket.mockResolvedValue(undefined);
        mocks.save.mockReturnValueOnce(new ApiProblem(400, { detail: "That token cannot reach acme-backups." }));
        mocks.save.mockResolvedValueOnce(undefined);
        open();
        expect(screen.getByLabelText("Cloudflare account")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Create bucket" }));
        await waitFor(() => expect(screen.getByText("Create an access key")).toBeTruthy());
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
});
