import { act, cleanup, fireEvent, render as renderInto, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

const mocks = vi.hoisted(() => ({
    deleteCompute: vi.fn(),
    progress: vi.fn(),
    retry: vi.fn(),
    context: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { computeContracts } from "@/shared/contracts/app/compute";
import { ComputeRemovalOptions } from "./compute-removal-content";
import { DecommissionProgress, DisconnectComputeDialog } from "./disconnect-compute-dialog";

const noProgress = { status: "NONE", totalNodes: 0, cleanedNodes: 0, failedNodes: 0, pendingNodes: 0, nodes: [] };

let api = createTestApi();
let routing = createTestRouter();
function Wrapper({ children }: { children: ReactNode }) {
    return (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

/** Renders inside a fresh test API whose removal routes answer through the mocks. */
function render(ui: ReactElement) {
    api = createTestApi();
    routing = createTestRouter();
    api.answer(computeContracts.getComputeRemoval, () => mocks.context());
    api.answer(computeContracts.getComputeDecommission, ({ params }) => mocks.progress(params.computeId));
    api.answer(computeContracts.retryComputeCleanup, ({ params }) => mocks.retry(params.computeId));
    api.answer(computeContracts.removeCompute, ({ params, body }) => {
        const { confirmation, mode, eraseData } = body as { confirmation: string; mode: string; eraseData: boolean };
        return mocks.deleteCompute(params.computeId, confirmation, mode, eraseData);
    });
    return renderInto(ui, { wrapper: Wrapper });
}

describe("Compute removal confirmations", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.context.mockResolvedValue({ kind: "MANAGED", environmentCount: 0, backupsKeptUntil: null });
        mocks.progress.mockResolvedValue(noProgress);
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

    it("offers only removal for an unused setup and never requests data erasure", async () => {
        mocks.context.mockResolvedValue({ kind: "DRAFT", environmentCount: 0, backupsKeptUntil: null });
        mocks.deleteCompute.mockResolvedValue({ deleted: true });
        render(
            <DisconnectComputeDialog computeId="draft" computeName="Draft" environmentCount={0}>
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        await waitFor(() => expect(screen.getByRole("button", { name: "Remove setup" })).toBeTruthy());
        expect(screen.queryByRole("checkbox")).toBeNull();
        expect(screen.queryByRole("combobox")).toBeNull();
        // Setup may have stopped partway on a Server, so its cleanup command is still offered.
        expect(screen.getByText("sudo /usr/local/bin/fastploy-agent uninstall")).toBeTruthy();
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Draft" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove setup" })));
        await waitFor(() => expect(mocks.deleteCompute).toHaveBeenCalledWith("draft", "Draft", "CANCEL_SETUP", false));
    });

    it("says up front until when Backups of deleted databases keep a Compute, and offers no removal before then", async () => {
        mocks.context.mockResolvedValue({
            kind: "UNMANAGED",
            environmentCount: 0,
            backupsKeptUntil: "2026-12-19T20:03:53.676Z",
        });
        render(
            <DisconnectComputeDialog computeId="spare" computeName="Spare" environmentCount={0}>
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        await waitFor(() => expect(screen.getByText(/stay restorable until/)).toBeTruthy());
        expect(screen.getByText(/no Server of this Compute on record/)).toBeTruthy();
        expect(screen.queryByRole("textbox")).toBeNull();
        expect((screen.getByRole("button", { name: "Forget Compute" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("keeps the dialog open on failure and prevents duplicate removal requests", async () => {
        mocks.context.mockResolvedValue({ kind: "DRAFT", environmentCount: 0, backupsKeptUntil: null });
        const request = Promise.withResolvers<unknown>();
        mocks.deleteCompute.mockReturnValue(request.promise);
        render(
            <DisconnectComputeDialog computeId="draft" computeName="Draft" environmentCount={0}>
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        await waitFor(() => expect(screen.getByRole("button", { name: "Remove setup" })).toBeTruthy());
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Draft" } });
        const button = screen.getByRole("button", { name: "Remove setup" });
        fireEvent.click(button);
        await waitFor(() => expect(mocks.deleteCompute).toHaveBeenCalledTimes(1));
        fireEvent.click(button);
        await act(async () => request.reject(new Error("Removal failed")));
        expect(mocks.deleteCompute).toHaveBeenCalledTimes(1);
        await waitFor(() =>
            expect(screen.getByRole("button", { name: "Remove setup" }).hasAttribute("disabled")).toBe(false),
        );
    });

    it("blocks removal while an environment still uses the Compute", () => {
        render(
            <DisconnectComputeDialog computeId="compute-1" computeName="Production" environmentCount={1}>
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        expect(screen.getByText("Move or delete the Environment on this Compute first.")).toBeTruthy();
        const remove = screen.getByRole("button", { name: "Decommission Compute" });
        expect(remove.hasAttribute("disabled")).toBe(true);
        fireEvent.click(remove);
        expect(mocks.deleteCompute).not.toHaveBeenCalled();
        expect(screen.getByRole("link", { name: "Open Projects" }).getAttribute("href")).toBe("/projects");
    });

    it("links each Project that still uses the Compute", () => {
        render(
            <DisconnectComputeDialog
                computeId="compute-1"
                computeName="Production"
                environmentCount={1}
                projects={[{ id: "project-1", name: "Shop" }]}
            >
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        expect(screen.getByRole("link", { name: "Shop" }).getAttribute("href")).toBe("/project-1");
    });

    it("requires the exact name and passes the explicitly chosen erase-data setting", async () => {
        mocks.deleteCompute.mockResolvedValue({ deleted: false });
        render(
            <DisconnectComputeDialog computeId="compute-1" computeName="Production" environmentCount={0}>
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        await waitFor(() => expect(mocks.context).toHaveBeenCalled());
        const remove = screen.getByRole("button", { name: "Decommission Compute" });
        await act(async () => {});
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "production" } });
        expect(remove.hasAttribute("disabled")).toBe(true);
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Production" } });
        fireEvent.click(screen.getByRole("checkbox"));
        await act(async () => fireEvent.click(remove));
        await waitFor(() =>
            expect(mocks.deleteCompute).toHaveBeenCalledWith("compute-1", "Production", "UNINSTALL", true),
        );
        expect(await screen.findByText("Servers uninstalled")).toBeTruthy();
        expect(screen.getByText("You can close this. Cleanup continues.")).toBeTruthy();
        // Nothing failed and nothing is silent, so there is no cleanup command to run by hand.
        expect(screen.queryByText(/cleanup\.sh/)).toBeNull();
    });

    it("keeps emergency forgetting separately confirmed and never requests data erasure", async () => {
        mocks.progress.mockResolvedValue({
            status: "PARTIAL",
            totalNodes: 2,
            cleanedNodes: 0,
            failedNodes: 1,
            pendingNodes: 1,
            nodes: [{ name: "node-1", status: "ERROR", attempts: 1, lastError: "Offline" }],
        });
        mocks.deleteCompute.mockResolvedValue({ deleted: true });
        render(
            <DisconnectComputeDialog
                computeId="compute-1"
                computeName="Production"
                environmentCount={0}
                decommissioning
            >
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        expect(await screen.findByRole("heading", { name: "Uninstalling Fastploy from 2 Servers" })).toBeTruthy();
        expect(screen.getByText("Cleanup failed on 1 Server")).toBeTruthy();
        expect(screen.getByRole("button", { name: /Copy cleanup command/ })).toBeTruthy();
        const forget = screen.getByRole("button", { name: "Forget remaining Servers" });
        expect(forget.hasAttribute("disabled")).toBe(true);
        fireEvent.change(screen.getByRole("textbox", { name: "Enter Production to forget remaining Servers" }), {
            target: { value: "Production" },
        });
        await act(async () => fireEvent.click(forget));
        await waitFor(() =>
            expect(mocks.deleteCompute).toHaveBeenCalledWith("compute-1", "Production", "FORGET", false),
        );
    });

    it("names a Server that is not answering and shows how to clean it by hand", async () => {
        mocks.progress.mockResolvedValue({
            status: "RUNNING",
            totalNodes: 1,
            cleanedNodes: 0,
            failedNodes: 0,
            pendingNodes: 1,
            nodes: [{ name: "srv830617", status: "DECOMMISSIONING", attempts: 0, silent: true }],
        });
        render(
            <DisconnectComputeDialog
                computeId="compute-1"
                computeName="Production"
                environmentCount={0}
                decommissioning
            >
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        expect((await screen.findByRole("alert")).textContent).toBe(
            "srv830617 isn't answering. Run the cleanup command on it, or forget the remaining Servers.",
        );
        expect(screen.getByRole("button", { name: /Copy cleanup command/ })).toBeTruthy();
    });

    it("shows manual cleanup instructions for forget mode and hides erase-data controls", () => {
        render(
            <ComputeRemovalOptions
                computeId="compute-1"
                computeName="Production"
                value={{ mode: "FORGET", confirmation: "", eraseData: false }}
                onChange={vi.fn()}
            />,
        );
        expect(screen.queryByRole("checkbox")).toBeNull();
        expect(screen.getByText("sudo /usr/local/bin/fastploy-agent uninstall")).toBeTruthy();
    });

    it("follows a Compute being decommissioned with its dialog closed, and leaves its page once it is gone", async () => {
        mocks.progress.mockResolvedValue({ ...noProgress, status: "SUCCEEDED" });
        render(
            <DisconnectComputeDialog
                computeId="compute-1"
                computeName="Production"
                environmentCount={0}
                decommissioning
            >
                <button type="button">View cleanup progress</button>
            </DisconnectComputeDialog>,
        );
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/compute" })),
        );
        expect(mocks.progress).toHaveBeenCalledWith("compute-1");

        // A Compute nobody is removing is not followed until its removal starts.
        cleanup();
        render(
            <DisconnectComputeDialog computeId="compute-2" computeName="Staging" environmentCount={0}>
                <button type="button">Remove</button>
            </DisconnectComputeDialog>,
        );
        await act(async () => {});
        expect(mocks.progress).not.toHaveBeenCalledWith("compute-2");
    });

    it("leaves the cleanup command out while Fastploy decommissions the Servers itself", () => {
        render(
            <ComputeRemovalOptions
                computeId="compute-1"
                computeName="Production"
                value={{ mode: "UNINSTALL", confirmation: "", eraseData: false }}
                onChange={vi.fn()}
            />,
        );
        expect(screen.queryByText(/cleanup\.sh/)).toBeNull();
        expect(screen.getByRole("checkbox")).toBeTruthy();
    });

    it("follows a decommissioning Compute in place on its page", async () => {
        mocks.progress.mockResolvedValue({
            status: "RUNNING",
            totalNodes: 3,
            cleanedNodes: 1,
            failedNodes: 0,
            pendingNodes: 2,
            nodes: [],
        });
        render(<DecommissionProgress computeId="compute-1" computeName="Production" />);
        expect(screen.getByText("Uninstalling Fastploy")).toBeTruthy();
        expect(await screen.findByText("Uninstalling Fastploy from 3 Servers")).toBeTruthy();
        expect(screen.getByText("1/3")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Forget remaining Servers" })).toBeTruthy();
    });
});
