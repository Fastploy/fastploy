import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import PublicPortEditDialog from "./public-port-edit-dialog";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

beforeEach(() => {
    // The protocol select measures itself.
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
    vi.unstubAllGlobals();
});

const REFUSAL =
    "No Server of this Compute runs Apps and takes web traffic, so nothing would answer on a port that keeps the client's address. Give an Apps Server the Web traffic role on the Compute page, or don't keep the client's address.";

it("says why a port that keeps the client's address is refused, and stays open", async () => {
    const api = createTestApi();
    api.answer(appContracts.saveAppPublicPort, new ApiProblem(400, { detail: REFUSAL }));
    const now = new Date(0);
    render(
        <PublicPortEditDialog
            appId="app-1"
            appPublicPort={{
                id: "e1",
                appId: "app-1",
                computeId: "compute-1",
                port: 7880,
                publicPort: 30882,
                protocol: "UDP",
                keepClientAddress: true,
                createdAt: now,
                updatedAt: now,
            }}
        >
            <button type="button">Edit</button>
        </PublicPortEditDialog>,
        { wrapper: api.wrapper },
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Edit" })));
    expect(screen.getByText(/so its Replicas run only on Servers with the Apps and Web traffic roles/)).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));

    await waitFor(() => expect(screen.getByText(REFUSAL)).toBeTruthy());
    expect(api.calls.find(({ contract }) => contract === appContracts.saveAppPublicPort)).toMatchObject({
        params: { appId: "app-1" },
        body: { id: "e1", keepClientAddress: true },
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
});
