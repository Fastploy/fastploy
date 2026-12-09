import { type AssignedJob, type AssignmentServer, jobAssignment } from "./job-assignment.utils";

const server = (id: string, patch: Partial<AssignmentServer> = {}): AssignmentServer => ({
    id,
    roles: ["general"],
    status: "ACTIVE",
    schedulable: true,
    connected: true,
    capabilities: ["tasks"],
    ...patch,
});

const job = (jobId: string, serverId: string | null, patch: Partial<AssignedJob> = {}): AssignedJob => ({
    jobId,
    serverId,
    movingTo: null,
    sealedOn: null,
    ...patch,
});

describe("jobAssignment", () => {
    it("puts each job without a Server on the open Server holding the fewest", () => {
        const moves = jobAssignment([server("a"), server("b")], [job("j1", null), job("j2", null), job("j3", null)]);
        expect(moves).toEqual([
            { jobId: "j1", from: null, to: "a" },
            { jobId: "j2", from: null, to: "b" },
            { jobId: "j3", from: null, to: "a" },
        ]);
    });

    it("leaves jobs where they are while their Servers keep them, even unreachable ones", () => {
        const servers = [server("a", { connected: false }), server("b")];
        expect(jobAssignment(servers, [job("j1", "a"), job("j2", "b")])).toEqual([]);
    });

    it("takes no Server that is not an open, connected Apps Server running tasks", () => {
        const closed = [
            server("a", { roles: ["database"] }),
            server("b", { status: "DRAINING" }),
            server("c", { connected: false }),
            server("d", { schedulable: false }),
            server("e", { capabilities: [] }),
        ];
        expect(jobAssignment(closed, [job("j1", null)])).toEqual([]);
        expect(jobAssignment([...closed, server("f")], [job("j1", null)])).toEqual([
            { jobId: "j1", from: null, to: "f" },
        ]);
    });

    it("moves a job off a Server that was drained, removed, lost the Apps role or no longer holds its Deployment", () => {
        const servers = [
            server("a", { status: "DRAINING" }),
            server("b", { roles: ["database"] }),
            server("c"),
            server("d", { schedulable: false }),
        ];
        const moves = jobAssignment(servers, [
            job("j1", "a"),
            job("j2", "b"),
            job("j3", "gone"),
            job("j4", "c", { sealedOn: new Set(["e"]) }),
            job("j5", "d", { sealedOn: new Set(["c", "d"]) }),
        ]);
        expect(moves).toEqual([
            { jobId: "j1", from: "a", to: "c" },
            { jobId: "j2", from: "b", to: "c" },
            { jobId: "j3", from: null, to: "c" },
            { jobId: "j5", from: "d", to: "c" },
        ]);
    });

    it("places a job only on a Server its Deployment is sealed to", () => {
        const moves = jobAssignment([server("a"), server("b")], [job("j1", null, { sealedOn: new Set(["b"]) })]);
        expect(moves).toEqual([{ jobId: "j1", from: null, to: "b" }]);
    });

    it("moves one job per pass from the fullest Server to one that joined", () => {
        const jobs = ["j1", "j2", "j3", "j4"].map((id) => job(id, "a"));
        expect(jobAssignment([server("a"), server("b")], jobs)).toEqual([{ jobId: "j1", from: "a", to: "b" }]);
        expect(jobAssignment([server("a"), server("b")], [job("j1", "a"), job("j2", "a"), job("j3", "b")])).toEqual([]);
    });

    it("counts a move under way at its target and keeps it while the target can take the job", () => {
        const jobs = [job("j1", "a", { movingTo: "b" }), job("j2", "a"), job("j3", "a")];
        expect(jobAssignment([server("a"), server("b")], jobs)).toEqual([]);
    });

    it("calls a move off when its target can no longer take the job and its Server keeps it", () => {
        const servers = [server("a"), server("b", { status: "DRAINING" })];
        expect(jobAssignment(servers, [job("j1", "a", { movingTo: "b" })])).toEqual([
            { jobId: "j1", from: "a", to: "a" },
        ]);
    });

    it("sends a moving job elsewhere when neither its Server nor its target can keep it", () => {
        const servers = [server("a", { status: "DRAINING" }), server("b", { schedulable: false }), server("c")];
        expect(jobAssignment(servers, [job("j1", "a", { movingTo: "b" })])).toEqual([
            { jobId: "j1", from: "a", to: "c" },
        ]);
    });
});
