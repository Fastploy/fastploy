import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/web/components/custom/select-form-field", () => ({
    default: ({
        form,
        name,
        label,
        values,
    }: {
        form: { setValue: (name: string, value: string) => void };
        name: string;
        label: string;
        values: [string, string][];
    }) => (
        <select aria-label={label} defaultValue="" onChange={(event) => form.setValue(name, event.target.value)}>
            <option value="">Select a Volume</option>
            {values.map(([value, text]) => (
                <option key={value} value={value}>
                    {text}
                </option>
            ))}
        </select>
    ),
}));

import SharedStorageEditDialog from "./shared-storage-edit-overlay";

beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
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

    it("mounts the chosen Volume where its own App mounts it, unless the person typed another path", async () => {
        const shareable = [
            { id: "uploads", containerMountPath: "/uploads", size: 2048, app: { name: "web" } },
            { id: "cache", containerMountPath: "/cache", size: 1024, app: { name: "worker" } },
        ];
        openDialog(shareable);
        const path = await screen.findByLabelText<HTMLInputElement>("Mount path");
        expect(path.value).toBe("");

        fireEvent.change(screen.getByLabelText("Volume"), { target: { value: "uploads" } });
        await waitFor(() => expect(path.value).toBe("/uploads"));

        fireEvent.change(path, { target: { value: "/files" } });
        fireEvent.change(screen.getByLabelText("Volume"), { target: { value: "cache" } });
        await waitFor(() => expect(screen.getByText("1 GB")).toBeTruthy());
        expect(path.value).toBe("/files");
    });

    it("says so when the API refuses", async () => {
        openDialog(new ApiProblem(403, { detail: "No access" }));

        await waitFor(() => expect(screen.getByText("No attachable Volumes")).toBeTruthy());
        expect(toast.error).toHaveBeenCalledWith("Couldn't load attachable Volumes. Close and reopen to retry.");
    });
});
