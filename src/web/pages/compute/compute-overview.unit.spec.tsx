import { cleanup, render as renderInto, screen, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { OutputOf } from "@/shared/api/client";
import type { computeContracts } from "@/shared/contracts/app/compute";

vi.mock("./compute-dialogs", () => ({
    ResumeComputeConnectionDialog: ({ children }: { children: ReactNode }) => children,
    ConnectComputeDialog: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./disconnect-compute-dialog", () => ({
    DisconnectComputeDialog: ({ children, decommissioning }: { children: ReactNode; decommissioning?: boolean }) => (
        <div data-decommissioning={String(decommissioning)}>{children}</div>
    ),
}));

import ComputeOverview from "./compute-overview";

type ComputeSummary = OutputOf<typeof computeContracts.listComputes>[number];

const summary = (overrides: Partial<ComputeSummary>): ComputeSummary => ({
    id: "compute-1",
    name: "Production",
    status: "READY",
    publicIpv4: "203.0.113.10",
    serverCount: 2,
    projectCount: 1,
    environmentCount: 3,
    appCount: 4,
    ...overrides,
});

const row = (name: string) => screen.getByRole("link", { name }).closest("div.relative") as HTMLElement;

const render = (ui: ReactElement) => renderInto(ui, { wrapper: createTestRouter().wrapper });

describe("ComputeOverview", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(cleanup);

    it("offers to connect Compute when there is none", () => {
        render(<ComputeOverview computeResources={[]} />);
        expect(screen.getByText("No Compute yet")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Connect Compute" })).toBeTruthy();
    });

    it("lists each Compute on one row and keeps setup actions for unfinished ones", () => {
        render(
            <ComputeOverview
                computeResources={[
                    summary({}),
                    summary({
                        id: "compute-2",
                        name: "Edge",
                        status: "CONNECTING",
                        publicIpv4: null,
                        serverCount: undefined,
                    }),
                    summary({ id: "compute-3", name: "Old", status: "UNREACHABLE" }),
                    summary({ id: "compute-4", name: "Retired", status: "DECOMMISSIONING" }),
                ]}
            />,
        );
        const ready = within(row("Production"));
        expect(ready.getByText("Connected")).toBeTruthy();
        expect(ready.getByText("203.0.113.10")).toBeTruthy();
        expect(ready.getByText("2 Servers · 3 Environments · 4 Apps")).toBeTruthy();
        // Nothing but its address sets a Compute apart: no availability choice.
        expect(ready.queryByText(/Highly available|Standard|private network/)).toBeNull();
        expect(ready.queryByRole("button")).toBeNull();

        const connecting = within(row("Edge"));
        expect(connecting.getByText("Setup pending")).toBeTruthy();
        expect(connecting.getByText("3 Environments · 4 Apps")).toBeTruthy();
        expect(connecting.getByRole("button", { name: "Continue setup" })).toBeTruthy();

        const unreachable = within(row("Old"));
        expect(unreachable.getByText("Needs attention")).toBeTruthy();
        expect(unreachable.getByRole("button", { name: "Reconnect" })).toBeTruthy();
        // It connected once, so its removal lives in its Settings, not in the list.
        expect(unreachable.queryByRole("button", { name: "Remove" })).toBeNull();
        expect(connecting.getByRole("button", { name: "Remove" })).toBeTruthy();

        const retired = within(row("Retired"));
        expect(retired.getByText("Removing")).toBeTruthy();
        expect(retired.queryByRole("button", { name: "Reconnect" })).toBeNull();
        expect(retired.getByRole("button", { name: "View progress" }).parentElement?.dataset.decommissioning).toBe(
            "true",
        );
    });

    it("pages past ten Compute", () => {
        render(
            <ComputeOverview
                computeResources={Array.from({ length: 13 }, (_, index) =>
                    summary({ id: `c${index}`, name: `Compute ${index}` }),
                )}
            />,
        );
        expect(screen.getAllByRole("link", { name: /^Compute \d+$/ })).toHaveLength(10);
        expect(screen.getByText("Page 1 of 2")).toBeTruthy();
    });
});
