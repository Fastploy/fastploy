import type { ProjectExtendedModel } from "@/shared/model/project-extended.model";
import type { ServerInfoModel } from "@/shared/model/server-info.model";
import type { ServerResourceModel } from "@/shared/model/server-resource.model";
import {
    countComputeApps,
    getEnvironmentIds,
    getProjectsForCompute,
    toLifecycleNode,
    withServerResources,
} from "./compute-page.utils";

describe("Compute project and server helpers", () => {
    const projects = [
        {
            id: "p1",
            environments: [
                { id: "e1", computeId: "c1" },
                { id: "e2", computeId: "c2" },
            ],
            apps: [{ environmentId: "e1" }, { environmentId: "e1" }, { environmentId: "e2" }],
        },
        { id: "p2", environments: [{ id: "e3", computeId: "c2" }], apps: [{ environmentId: "e3" }] },
    ] as unknown as ProjectExtendedModel[];

    it("selects the projects, environments and apps that run on a Compute", () => {
        const onCompute = getProjectsForCompute(projects, "c1");
        expect(onCompute.map(({ id }) => id)).toEqual(["p1"]);
        const environmentIds = getEnvironmentIds(onCompute, "c1");
        expect([...environmentIds]).toEqual(["e1"]);
        expect(countComputeApps(onCompute, environmentIds)).toBe(2);
        expect(countComputeApps(projects, getEnvironmentIds(projects, "c2"))).toBe(2);
    });

    it("attaches resource usage by server name and tolerates missing inventory", () => {
        const servers = [{ name: "a" }, { name: "b" }] as ServerInfoModel[];
        const usage = [{ name: "b", cpuPercent: 10 }] as unknown as ServerResourceModel[];
        expect(withServerResources(servers, usage)).toEqual([
            { name: "a", resources: undefined },
            { name: "b", resources: usage[0] },
        ]);
        expect(withServerResources(servers, undefined)[0].resources).toBeUndefined();
        expect(withServerResources(undefined, usage)).toEqual([]);
    });

    it("maps node records with and without a cleanup task", () => {
        expect(
            toLifecycleNode({
                name: "n1",
                status: "REMOVING",
                lastError: "node error",
                drainWaitingFor: null,
                install: null,
                cleanupTask: { mode: "FINALIZE", attempts: 2, lastError: "cleanup error" },
            }),
        ).toEqual({
            name: "n1",
            status: "REMOVING",
            phase: "FINALIZE",
            attempts: 2,
            lastError: "cleanup error",
            waitingFor: null,
            install: null,
        });
        expect(
            toLifecycleNode({
                name: "n3",
                status: "DECOMMISSIONING",
                lastError: null,
                drainWaitingFor: "Starting web on other Servers before it stops here.",
                install: null,
                cleanupTask: { mode: "DRAIN", attempts: 0, lastError: null },
            }),
        ).toMatchObject({ phase: "DRAIN", waitingFor: "Starting web on other Servers before it stops here." });
        expect(
            toLifecycleNode({
                name: "n2",
                status: "ERROR",
                lastError: "boom",
                drainWaitingFor: null,
                install: null,
                cleanupTask: null,
            }),
        ).toEqual({
            name: "n2",
            status: "ERROR",
            phase: undefined,
            attempts: 0,
            lastError: "boom",
            waitingFor: null,
            install: null,
        });
    });
});
