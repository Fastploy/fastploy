import { cleanup, render as renderDom, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import {
    type MaintenanceRunView,
    type OperatorMaintenanceView,
    updatesRunning,
} from "@/shared/model/maintenance.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import FastployOsUpdates from "./fastploy-os-updates";

const run = (overrides: Partial<MaintenanceRunView> = {}): MaintenanceRunView => ({
    id: "run-1",
    computeName: "internal-compute",
    bundleVersion: "0.64.0",
    platformVersion: "0.70.1",
    canary: true,
    state: "RUNNING",
    lastError: null,
    createdAt: new Date("2026-12-08T03:00:00Z"),
    finishedAt: null,
    steps: [
        {
            id: "step-1",
            serverName: "test-bed-1",
            state: "DONE",
            component: "PROXY",
            error: null,
            waitingFor: null,
            finishedAt: new Date("2026-12-08T03:05:00Z"),
        },
        {
            id: "step-2",
            serverName: "test-bed-2",
            state: "DRAINING",
            component: null,
            error: null,
            waitingFor: "web is moving to test-bed-1.",
            finishedAt: null,
        },
    ],
    ...overrides,
});

const view = (overrides: Partial<OperatorMaintenanceView> = {}): OperatorMaintenanceView => ({
    target: { platformVersion: "0.70.1", version: "0.64.0" },
    fleetWaitingFor: "The canary Compute internal-compute updates to 0.64.0 first.",
    runs: [run()],
    ...overrides,
});

afterEach(cleanup);
const render = (ui: ReactElement) => renderDom(<TooltipProvider>{ui}</TooltipProvider>);

describe("FastployOsUpdates", () => {
    it("shows the version, what the fleet waits for and each Server's step", () => {
        render(<FastployOsUpdates view={view()} />);

        expect(screen.getByText("0.64.0", { selector: ".count .mono" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Every Server moves to this Fastploy OS version" })).toBeTruthy();
        expect(screen.getByText("The canary Compute internal-compute updates to 0.64.0 first.")).toBeTruthy();
        expect(screen.getByText("Canary")).toBeTruthy();
        expect(screen.getByText("Proxy")).toBeTruthy();
        expect(screen.getByText("Moving Apps")).toBeTruthy();
        expect(screen.getByText("web is moving to test-bed-1.")).toBeTruthy();
    });

    it("shows why a run failed, and that the steps after it did not run", () => {
        const failed = run({
            state: "FAILED",
            canary: false,
            lastError: "test-bed-2: fastploy-proxy 0.64.0 did not take over",
            steps: [
                {
                    id: "step-1",
                    serverName: "test-bed-2",
                    state: "FAILED",
                    component: "PROXY",
                    error: "fastploy-proxy 0.64.0 did not take over",
                    waitingFor: null,
                    finishedAt: new Date("2026-12-08T03:05:00Z"),
                },
                {
                    id: "step-2",
                    serverName: "test-bed-3",
                    state: "PENDING",
                    component: null,
                    error: null,
                    waitingFor: null,
                    finishedAt: null,
                },
            ],
        });
        render(<FastployOsUpdates view={view({ fleetWaitingFor: null, runs: [failed] })} />);

        expect(screen.getByText("fastploy-proxy 0.64.0 did not take over")).toBeTruthy();
        expect(screen.getByText("Did not run")).toBeTruthy();
        expect(screen.queryByText("test-bed-2: fastploy-proxy 0.64.0 did not take over")).toBeNull();
    });

    it("says when no run happened yet, or the release pins no Fastploy OS", () => {
        render(<FastployOsUpdates view={view({ target: null, fleetWaitingFor: null, runs: [] })} />);

        expect(screen.getByText("This release pins no Fastploy OS, so no Server updates.")).toBeTruthy();
        expect(screen.getByText("No updates yet")).toBeTruthy();
    });

    it("is read often only while a run is running", () => {
        expect(updatesRunning(view())).toBe(true);
        expect(updatesRunning(view({ runs: [run({ state: "COMPLETED" })] }))).toBe(false);
    });
});
