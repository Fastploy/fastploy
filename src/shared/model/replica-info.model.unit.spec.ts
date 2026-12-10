import { replicaLabel } from "./replica-info.model";

describe("replicaLabel", () => {
    it("says a Replica's phase while its Server answers, and its Server's state once it doesn't", () => {
        expect(replicaLabel({ phase: "RUNNING", serverReach: "CONNECTED" })).toBe("Running");
        expect(replicaLabel({ phase: "RUNNING", serverReach: "UNREACHABLE" })).toBe("Server offline");
        expect(replicaLabel({ phase: "RUNNING", serverReach: "LOST" })).toBe("Server lost");
    });
});
