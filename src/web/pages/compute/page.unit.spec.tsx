import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { computeContracts } from "@/shared/contracts/app/compute";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./compute-dialogs", () => ({ ConnectComputeDialog: () => <button type="button">Add Compute</button> }));
vi.mock("./compute-overview", () => ({
    default: ({ computeResources }: { computeResources: { name: string }[] }) => (
        <p>{computeResources.map(({ name }) => name).join(", ")}</p>
    ),
}));

import { fleetLine } from "./compute-list.utils";
import ComputePage from "./page";

/** The test API's providers inside a router at `url`, for components that link or navigate. */
function withRouting(api: ReturnType<typeof createTestApi>, routing = createTestRouter("/compute")) {
    return ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

afterEach(cleanup);

const compute = {
    id: "compute-1",
    name: "Production",
    status: "READY",
    publicIpv4: null,
    serverCount: 1,
    projectCount: 1,
    environmentCount: 1,
    appCount: 2,
};

function renderPage({ admin = true, computes = [compute] as unknown } = {}) {
    const api = createTestApi();
    api.answer(appContracts.getMe, testMe({ admin }));
    api.answer(computeContracts.listComputes, computes);
    render(<ComputePage />, { wrapper: withRouting(api) });
    return api;
}

describe("the Compute page", () => {
    it("lists the Organization's Computes from the API, with Add Compute once there is one", async () => {
        renderPage();
        expect(await screen.findByText("Production")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Add Compute" })).toBeTruthy();
    });

    it("leaves Add Compute to the empty list's own button", async () => {
        const api = renderPage({ computes: [] });
        await screen.findByRole("heading", { name: "Compute" });
        await vi.waitFor(() => expect(api.calls).toHaveLength(2));
        expect(screen.queryByRole("button", { name: "Add Compute" })).toBeNull();
    });

    it("shows the problem when the list cannot load", async () => {
        renderPage({ computes: new ApiProblem(503, { title: "Service unavailable", detail: "Try again." }) });
        expect(await screen.findByText(/Try again/)).toBeTruthy();
    });

    it("shows No access to someone who may not manage Compute", async () => {
        renderPage({ admin: false });
        expect(await screen.findByText("No access")).toBeTruthy();
    });
});

describe("the line under the title", () => {
    it("says whether every Compute is connected, then how many Servers and Apps they hold", () => {
        const compute = (status: string, serverCount?: number, appCount = 2) => ({ status, serverCount, appCount });
        expect(fleetLine([compute("READY", 3)])).toBe("Connected · 3 Servers · 2 Apps");
        expect(fleetLine([compute("READY", 1), compute("READY", 1, 1)])).toBe("All 2 connected · 2 Servers · 3 Apps");
        expect(fleetLine([compute("READY", 1), compute("UNREACHABLE", undefined, 0)])).toBe(
            "1 of 2 Compute needs attention · 1 Server · 2 Apps",
        );
        expect(fleetLine([compute("CONNECTING", undefined, 0)])).toBe("0 of 1 connected · 0 Apps");
        expect(fleetLine([])).toBe("Where your Apps run. Connect your Servers to start.");
    });
});
