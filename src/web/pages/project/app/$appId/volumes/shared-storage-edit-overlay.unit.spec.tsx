import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import SharedStorageEditDialog from "./shared-storage-edit-overlay";

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

function openDialog(answer: unknown) {
    const api = createTestApi();
    api.answer(appContracts.getShareableVolumes, answer);
    render(
        <SharedStorageEditDialog app={createTestApp()}>
            <button type="button">Attach</button>
        </SharedStorageEditDialog>,
        { wrapper: api.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
}

describe("SharedStorageEditDialog", () => {
    it("stops loading and says so when the attachable Volumes cannot be fetched", async () => {
        openDialog(new ApiProblem(502, { detail: "network down" }));

        await waitFor(() =>
            expect(toast.error).toHaveBeenCalledWith("Couldn't load attachable Volumes. Close and reopen to retry."),
        );
        expect(screen.queryByText("Loading Volumes…")).toBeNull();
        expect(screen.getByText("No attachable Volumes")).toBeTruthy();
    });

    it("says so when the API refuses", async () => {
        openDialog(new ApiProblem(403, { detail: "No access" }));

        await waitFor(() => expect(screen.getByText("No attachable Volumes")).toBeTruthy());
        expect(toast.error).toHaveBeenCalledWith("Couldn't load attachable Volumes. Close and reopen to retry.");
    });
});
