import { rolloutProgress } from "./app-replicas.utils";

describe("rolloutProgress", () => {
    it("counts the ready Replicas of a rollout that asks for more than one", () => {
        expect(rolloutProgress({ deploymentStatus: "DEPLOYING", replicas: 3, readyReplicas: 2 })).toBe(
            " · 2 of 3 Replicas",
        );
        expect(rolloutProgress({ deploymentStatus: "DEPLOYING", replicas: 2 })).toBe(" · 0 of 2 Replicas");
    });

    it("says nothing for one Replica, a finished rollout, an App not deploying, or no status", () => {
        expect(rolloutProgress({ deploymentStatus: "DEPLOYING", replicas: 1, readyReplicas: 0 })).toBe("");
        expect(rolloutProgress({ deploymentStatus: "DEPLOYING", replicas: 3, readyReplicas: 3 })).toBe("");
        expect(rolloutProgress({ deploymentStatus: "DEPLOYED", replicas: 3, readyReplicas: 2 })).toBe("");
        expect(rolloutProgress(undefined)).toBe("");
    });
});
