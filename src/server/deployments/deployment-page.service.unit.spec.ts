const mocks = vi.hoisted(() => ({
    findDeployment: vi.fn(),
    findRollout: vi.fn(),
    liveReplicas: vi.fn(),
    historyEntry: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: { appDeployment: { findFirst: mocks.findDeployment }, rollout: { findFirst: mocks.findRollout } },
    },
}));
vi.mock("../runtime/runtime-client", () => ({ default: { liveReplicas: mocks.liveReplicas } }));
vi.mock("./deployment.service", () => ({ default: { getDeploymentHistoryEntryById: mocks.historyEntry } }));

import deploymentPageService from "./deployment-page.service";

const REQUEST = {
    sequence: BigInt(12),
    createdAt: new Date("2026-12-17T10:00:00Z"),
    buildStartedAt: new Date("2026-12-17T10:00:02Z"),
    buildFinishedAt: new Date("2026-12-17T10:01:13Z"),
    app: {
        name: "web",
        projectId: "shop",
        environmentId: "production",
        project: { name: "Shop" },
        environment: { name: "Production" },
    },
};
const ENTRY = { deploymentId: "d-12", createdAt: REQUEST.createdAt, status: "DEPLOYED" as const };
const replica = (serverName: string, deploymentId: string, ready: boolean) => ({ serverName, deploymentId, ready });

/** The request first, then the one before it and the one serving, as the service asks for them. */
function answer(previous: object | null, serving: object | null) {
    mocks.findDeployment.mockResolvedValueOnce(REQUEST).mockResolvedValueOnce(previous).mockResolvedValueOnce(serving);
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.historyEntry.mockResolvedValue(ENTRY);
    mocks.findRollout.mockResolvedValue({
        startedAt: new Date("2026-12-17T10:01:14Z"),
        acceptedAt: new Date("2026-12-17T10:01:49Z"),
        endedAt: null,
    });
    mocks.liveReplicas.mockResolvedValue([]);
});

describe("a Deployment's page", () => {
    it("names its App and says when each step ran, from its request and its latest rollout", async () => {
        answer(null, null);
        const page = await deploymentPageService.get("web", "d-12");
        expect(page?.app).toEqual({
            id: "web",
            name: "web",
            projectId: "shop",
            projectName: "Shop",
            environmentId: "production",
            environmentName: "Production",
        });
        expect(page?.deployment).toBe(ENTRY);
        expect(page?.times).toEqual({
            requestedAt: REQUEST.createdAt,
            buildStartedAt: REQUEST.buildStartedAt,
            buildFinishedAt: REQUEST.buildFinishedAt,
            rolloutStartedAt: new Date("2026-12-17T10:01:14Z"),
            liveAt: new Date("2026-12-17T10:01:49Z"),
            rolloutEndedAt: null,
        });
        expect(mocks.findRollout).toHaveBeenCalledWith(
            expect.objectContaining({ where: { deploymentId: "d-12" }, orderBy: { startedAt: "desc" } }),
        );
    });

    it("counts its own live Replicas on each Server, not the other Deployments'", async () => {
        answer(null, null);
        mocks.liveReplicas.mockResolvedValue([
            replica("fsn-1", "d-12", true),
            replica("fsn-2", "d-12", true),
            replica("fsn-1", "d-12", false),
            replica("fsn-3", "d-11", true),
        ]);
        const page = await deploymentPageService.get("web", "d-12");
        expect(page?.replicas).toEqual([
            { server: "fsn-1", replicas: 2, ready: 1 },
            { server: "fsn-2", replicas: 1, ready: 1 },
        ]);
    });

    const EARLIER = new Date("2026-12-10T22:00:00Z");

    it("names the Deployment that ran before it and the one serving, by what they ran", async () => {
        answer(
            { id: "d-11", createdAt: EARLIER, gitCommitHash: "58be3a0f", image: null, imageDigest: null },
            { id: "d-10", createdAt: EARLIER, gitCommitHash: null, image: "nginx:1.29", imageDigest: "sha256:ab" },
        );
        const page = await deploymentPageService.get("web", "d-12");
        expect(page?.previous).toEqual({
            deploymentId: "d-11",
            createdAt: EARLIER,
            gitCommit: "58be3a0f",
            image: undefined,
            imageDigest: undefined,
        });
        expect(page?.serving).toEqual({
            deploymentId: "d-10",
            createdAt: EARLIER,
            gitCommit: undefined,
            image: "nginx:1.29",
            imageDigest: "sha256:ab",
        });
        const [, previous, serving] = mocks.findDeployment.mock.calls.map(([args]) => args.where);
        expect(previous).toEqual({
            appId: "web",
            status: { in: ["APPLIED", "SUPERSEDED"] },
            sequence: { lt: BigInt(12) },
        });
        expect(serving).toEqual({ appId: "web", status: "APPLIED", id: { not: "d-12" } });
    });

    it("is undefined for a Deployment the App does not have", async () => {
        mocks.findDeployment.mockResolvedValueOnce(null);
        mocks.historyEntry.mockResolvedValue(undefined);
        expect(await deploymentPageService.get("web", "d-404")).toBeUndefined();
        expect(mocks.findDeployment).toHaveBeenCalledTimes(1);
    });
});
