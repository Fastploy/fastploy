import {
    type Canary,
    componentsFor,
    fleetWaitsFor,
    type MaintainedServer,
    type MaintenanceTarget,
    nextComponent,
    phaseTimeout,
} from "./maintenance.utils";

const target: MaintenanceTarget = {
    platformVersion: "0.70.1",
    agentVersion: "0.64.0",
    bundleVersion: "0.64.0",
    bundleSha256: "b".repeat(64),
};

const server = (overrides: Partial<MaintainedServer> = {}): MaintainedServer => ({
    agentVersion: "0.63.0",
    bundleVersion: "0.63.0",
    capabilities: ["containers", "proxy"],
    ...overrides,
});

describe("componentsFor", () => {
    it("updates the Agent first, then the runtime and the proxy of the bundle", () => {
        expect(componentsFor(server(), target)).toEqual(["AGENT", "RUNTIME", "PROXY"]);
    });

    it("leaves out the proxy of a Server that runs none", () => {
        expect(componentsFor(server({ capabilities: ["containers"] }), target)).toEqual(["AGENT", "RUNTIME"]);
    });

    it("takes only what is older", () => {
        expect(componentsFor(server({ agentVersion: "0.64.0" }), target)).toEqual(["RUNTIME", "PROXY"]);
        expect(componentsFor(server({ bundleVersion: "0.64.0" }), target)).toEqual(["AGENT"]);
        expect(componentsFor(server({ agentVersion: "0.64.0", bundleVersion: "0.64.0" }), target)).toEqual([]);
    });

    it("never downgrades, and leaves a version it cannot read alone", () => {
        expect(componentsFor(server({ agentVersion: "0.65.0", bundleVersion: "0.65.0" }), target)).toEqual([]);
        expect(componentsFor(server({ agentVersion: null, bundleVersion: null }), target)).toEqual([]);
        expect(componentsFor(server({ agentVersion: "dev" }), target)).toEqual(["RUNTIME", "PROXY"]);
    });
});

describe("nextComponent", () => {
    it("starts with the first component the Server takes", () => {
        expect(nextComponent(server(), target, null)).toBe("AGENT");
        expect(nextComponent(server({ agentVersion: "0.64.0", bundleVersion: "0.64.0" }), target, null)).toBeNull();
    });

    it("follows the Agent with the runtime, read from the Server it updated", () => {
        expect(nextComponent(server({ agentVersion: "0.64.0" }), target, "AGENT")).toBe("RUNTIME");
        // The new Agent confirmed, yet the version it reported has not reached the row: the Agent is not taken twice.
        expect(nextComponent(server(), target, "AGENT")).toBe("RUNTIME");
        expect(nextComponent(server({ agentVersion: "0.64.0", bundleVersion: "0.64.0" }), target, "AGENT")).toBeNull();
    });

    it("follows the runtime with the proxy once the bundle is installed, where the Server runs one", () => {
        const installed = server({ agentVersion: "0.64.0", bundleVersion: "0.64.0" });
        expect(nextComponent(installed, target, "RUNTIME")).toBe("PROXY");
        expect(nextComponent({ ...installed, capabilities: ["containers"] }, target, "RUNTIME")).toBeNull();
        expect(nextComponent(installed, target, "PROXY")).toBeNull();
    });
});

describe("fleetWaitsFor", () => {
    const canary = (overrides: Partial<Extract<Canary, { configured: true }>> = {}): Canary => ({
        configured: true,
        name: "internal-compute",
        ready: true,
        behind: true,
        run: "RUNNING",
        ...overrides,
    });

    it("lets the fleet start at once without a canary", () => {
        expect(fleetWaitsFor({ configured: false }, "0.64.0")).toBeNull();
    });

    it("holds the fleet until the canary's run completed", () => {
        expect(fleetWaitsFor(canary(), "0.64.0")).toBe("The canary Compute internal-compute updates to 0.64.0 first.");
        expect(fleetWaitsFor(canary({ run: null }), "0.64.0")).toBe(
            "The canary Compute internal-compute updates to 0.64.0 first.",
        );
        expect(fleetWaitsFor(canary({ run: "RUNNING", behind: false }), "0.64.0")).toBe(
            "The canary Compute internal-compute updates to 0.64.0 first.",
        );
        expect(fleetWaitsFor(canary({ run: "COMPLETED" }), "0.64.0")).toBeNull();
    });

    it("holds the fleet for good once the canary failed", () => {
        expect(fleetWaitsFor(canary({ run: "FAILED", behind: false }), "0.64.0")).toBe(
            "The canary Compute internal-compute failed to update to 0.64.0.",
        );
    });

    it("lets the fleet go when the canary has nothing to take", () => {
        expect(fleetWaitsFor(canary({ run: null, behind: false }), "0.64.0")).toBeNull();
    });

    it("holds the fleet while the canary is missing or not ready", () => {
        expect(fleetWaitsFor(canary({ name: null, run: null }), "0.64.0")).toBe(
            "The canary Compute in FP_CANARY_COMPUTE_ID does not exist.",
        );
        expect(fleetWaitsFor(canary({ ready: false, run: null }), "0.64.0")).toBe(
            "The canary Compute internal-compute is not ready.",
        );
    });
});

describe("phaseTimeout", () => {
    it("names the phase, its limit and what the step waited for", () => {
        expect(phaseTimeout("PENDING", null, "Its Agent is not connected.")).toBe(
            "The Server was not ready to update within 60 minutes. Its Agent is not connected.",
        );
        expect(phaseTimeout("DRAINING", null)).toBe(
            "The Server's Apps did not move to other Servers within 15 minutes.",
        );
        expect(phaseTimeout("UPDATING", "RUNTIME")).toBe("The Server did not update its runtime within 30 minutes.");
        expect(phaseTimeout("UPDATING", "PROXY")).toBe("The Server did not update its proxy within 30 minutes.");
    });
});
