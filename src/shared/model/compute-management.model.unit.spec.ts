import { countComputeWorkloads, toComputeOption, toComputeSummary } from "@/shared/model/compute-management.model";

describe("Compute client models", () => {
    const compute = {
        id: "compute-1",
        name: "Production",
        status: "READY",
        publicIpv4: "203.0.113.10",
        agentCredentialHash: "hashed-agent-credential",
        agentVersion: "0.1.0",
    };

    it("projects only the fields needed by Compute selectors", () => {
        expect(toComputeOption(compute)).toEqual({ id: "compute-1", name: "Production" });
    });

    it("serializes only the summary fields of a Compute", () => {
        expect(
            toComputeSummary(compute, { serverCount: 2, projectCount: 1, environmentCount: 2, appCount: 3 }),
        ).toEqual({
            id: "compute-1",
            name: "Production",
            status: "READY",
            publicIpv4: "203.0.113.10",
            serverCount: 2,
            projectCount: 1,
            environmentCount: 2,
            appCount: 3,
        });
    });
});

describe("countComputeWorkloads", () => {
    it("counts the Projects, Environments and Apps running on one Compute", () => {
        const projects = [
            {
                environments: [
                    { id: "prod", computeId: "c1" },
                    { id: "staging", computeId: "c2" },
                ],
                apps: [{ environmentId: "prod" }, { environmentId: "prod" }, { environmentId: "staging" }],
            },
            { environments: [{ id: "other", computeId: "c2" }], apps: [{ environmentId: "other" }] },
        ];
        expect(countComputeWorkloads("c1", projects)).toEqual({ projectCount: 1, environmentCount: 1, appCount: 2 });
        expect(countComputeWorkloads("c2", projects)).toEqual({ projectCount: 2, environmentCount: 2, appCount: 2 });
        expect(countComputeWorkloads("c3", projects)).toEqual({ projectCount: 0, environmentCount: 0, appCount: 0 });
    });
});
