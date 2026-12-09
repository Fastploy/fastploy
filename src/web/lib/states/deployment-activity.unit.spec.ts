import { useDeploymentActivity } from "./zustand.states";

const activeStatus = {
    appId: "app-1",
    appName: "API",
    projectId: "project-1",
    projectName: "Platform",
    environmentId: "env-1",
    deploymentStatus: "BUILDING" as const,
    hasDeployment: true,
    deploymentId: "deployment-1",
};

describe("deployment activity state", () => {
    beforeEach(() => {
        useDeploymentActivity.getState().clearActivities();
    });

    it("restores active snapshots once across reconnects and following watch events", () => {
        useDeploymentActivity.getState().syncStatus(activeStatus);
        expect(useDeploymentActivity.getState().activities).toHaveLength(1);
        expect(useDeploymentActivity.getState().activities[0].startedAt).toBeUndefined();
        useDeploymentActivity.getState().syncStatus(activeStatus);
        useDeploymentActivity.getState().syncStatus(activeStatus);
        expect(useDeploymentActivity.getState().activities).toHaveLength(1);
    });

    it("notifies no one when a status repeats what the activity says", () => {
        useDeploymentActivity.getState().syncStatus(activeStatus);
        const listener = vi.fn();
        const unsubscribe = useDeploymentActivity.subscribe(listener);
        useDeploymentActivity.getState().syncStatus({ ...activeStatus, readyReplicas: 1 });
        expect(listener).not.toHaveBeenCalled();
        useDeploymentActivity.getState().syncStatus({ ...activeStatus, deploymentStatus: "DEPLOYING" });
        expect(listener).toHaveBeenCalledTimes(1);
        unsubscribe();
    });

    it("uses the server deployment time when restoring an activity", () => {
        const deploymentStartedAt = "2026-09-11T17:41:44Z";
        useDeploymentActivity.getState().syncStatus({ ...activeStatus, deploymentStartedAt });
        expect(useDeploymentActivity.getState().activities[0].startedAt).toBe(deploymentStartedAt);
    });

    it("keeps failed workloads visible on refresh", () => {
        useDeploymentActivity.getState().syncStatus({ ...activeStatus, deploymentStatus: "ERROR" });
        expect(useDeploymentActivity.getState().activities[0].status).toBe("ERROR");
    });

    it("keeps the start time of an explicitly started deployment", () => {
        const startedAt = "2026-09-11T17:41:44Z";
        useDeploymentActivity.getState().startActivity({ ...activeStatus, status: "DEPLOYING", startedAt });
        useDeploymentActivity.getState().syncStatus(activeStatus);
        expect(useDeploymentActivity.getState().activities[0].startedAt).toBe(startedAt);
    });

    it("tracks active deployment status to completion", () => {
        useDeploymentActivity.getState().syncStatus({ ...activeStatus, environmentId: "env-1" });
        expect(useDeploymentActivity.getState().activities[0].environmentId).toBe("env-1");

        useDeploymentActivity.getState().syncStatus({ ...activeStatus, deploymentStatus: "DEPLOYED" });
        expect(useDeploymentActivity.getState().activities[0]).toMatchObject({ status: "DEPLOYED" });
    });

    it("does not create noise from already-completed initial snapshots", () => {
        useDeploymentActivity.getState().syncStatus({ ...activeStatus, deploymentStatus: "DEPLOYED" });
        expect(useDeploymentActivity.getState().activities).toHaveLength(0);
    });

    it("clears every deployment for a deleted App", () => {
        useDeploymentActivity.getState().syncStatus(activeStatus);
        useDeploymentActivity.getState().syncStatus({
            ...activeStatus,
            appId: "app-2",
            deploymentId: "deployment-2",
        });

        useDeploymentActivity.getState().removeActivitiesForApp("app-1");

        expect(useDeploymentActivity.getState().activities.map(({ appId }) => appId)).toEqual(["app-2"]);
    });
});
