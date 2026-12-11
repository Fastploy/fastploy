import { Constants } from "@/shared/utils/constants";
import { type BuildQueueServer, buildResources, buildServerFor } from "./build-queue.utils";

const GB = 1_000_000_000;

const server = (name: string, overrides: Partial<BuildQueueServer> = {}): BuildQueueServer => ({
    id: `${name}-id`,
    name,
    roles: ["general"],
    status: "ACTIVE",
    connected: true,
    schedulable: true,
    capabilities: ["builds", "builds.scoped"],
    memoryBytes: 8 * GB,
    sealingPublicKey: "age1key",
    claimedBytes: 0,
    ...overrides,
});

describe("buildServerFor", () => {
    const busy = server("busy", { claimedBytes: 6 * GB });
    const free = server("free", { claimedBytes: 1 * GB });

    it("runs one build at a time on the Server open to Apps with the most free memory", () => {
        expect(buildServerFor([busy, free], [], null)?.name).toBe("free");
        expect(buildServerFor([busy, free], [], Constants.BUILD_SERVER_AUTOMATIC_VALUE)?.name).toBe("free");
        expect(buildServerFor([busy, free], ["busy-id"], null)).toBeUndefined();
        expect(buildServerFor([busy, free], ["free-id"], Constants.BUILD_SERVER_AUTOMATIC_VALUE)).toBeUndefined();
    });

    it("passes over a Server whose Agent can't confine a build to its own image", () => {
        const dated = server("dated", { capabilities: ["builds"], memoryBytes: 64 * GB });
        expect(buildServerFor([dated, busy], [], null)?.name).toBe("busy");
        expect(buildServerFor([dated], [], null)).toBeUndefined();
    });

    it("chooses by name between Servers with the same free memory", () => {
        expect(buildServerFor([server("b"), server("a")], [], null)?.name).toBe("a");
    });

    it("runs one build at a time on each Build Server, and never on the Servers for Apps beside them", () => {
        const builders = [server("build-1", { roles: ["build"] }), server("build-2", { roles: ["build"] })];

        expect(buildServerFor([free, ...builders], [], null)?.name).toBe("build-1");
        expect(buildServerFor([free, ...builders], ["build-1-id"], null)?.name).toBe("build-2");
        expect(buildServerFor([free, ...builders], ["build-1-id", "build-2-id"], null)).toBeUndefined();
    });

    it("waits for a Build Server that cannot take the build rather than building beside the Apps", () => {
        expect(
            buildServerFor([free, server("build-1", { roles: ["build"], connected: false })], [], null),
        ).toBeUndefined();
    });

    it("runs builds one at a time on the Server the settings name, and waits while it cannot take one", () => {
        expect(buildServerFor([busy, free], [], "busy")?.name).toBe("busy");
        expect(buildServerFor([busy, free], ["busy-id"], "busy")).toBeUndefined();
        expect(buildServerFor([busy, free], [], "gone")).toBeUndefined();
    });

    it.each([
        ["is not active", { status: "DRAINING" }],
        ["is not connected", { connected: false }],
        ["has an Agent that does not build", { capabilities: ["tasks"] }],
        ["has no key to seal the build's secrets to", { sealingPublicKey: null }],
    ] as const)("never builds on a Server that %s", (_reason, overrides) => {
        expect(buildServerFor([server("only", overrides)], [], null)).toBeUndefined();
        expect(buildServerFor([server("only", overrides)], [], "only")).toBeUndefined();
    });

    it("never builds automatically on a Server closed to new work or without Apps", () => {
        expect(buildServerFor([server("cordoned", { schedulable: false })], [], null)).toBeUndefined();
        expect(buildServerFor([server("storage", { roles: ["storage"] })], [], null)).toBeUndefined();
    });
});

describe("buildResources", () => {
    const budget = { memoryLimit: 4096, cpuLimit: 2000, cpuReservation: 500 };

    it("keeps a build beside Apps within the Compute's limits", () => {
        expect(buildResources(budget, false)).toEqual({
            cpuLimitMillis: 2000,
            cpuReservationMillis: 500,
            memoryLimitBytes: 4_096_000_000,
        });
    });

    it("gives a build on a Build Server everything, with the reservation only", () => {
        expect(buildResources(budget, true)).toEqual({
            cpuLimitMillis: null,
            cpuReservationMillis: 500,
            memoryLimitBytes: null,
        });
    });
});
