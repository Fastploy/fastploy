import { busiestApps, ownVolumes, replicaSummary, volumesCount } from "./monitoring-tables.utils";
import { testApp, testVolume } from "./monitoring-test.fixture";

describe("the tables' words", () => {
    it("counts running Replicas of the wanted number, or of the autoscaling range", () => {
        expect(replicaSummary(testApp("a", { currentReplicas: 2, replicas: 3 }))).toBe("2 of 3");
        expect(
            replicaSummary(
                testApp("b", { autoscalingEnabled: true, autoscalingMinReplicas: 1, autoscalingMaxReplicas: 3 }),
            ),
        ).toBe("2 of 1–3");
    });

    it("lists the busiest App first, memory breaking a tie", () => {
        const apps = [
            testApp("quiet", { cpuUsagePercent: 1 }),
            testApp("heavy", { cpuUsagePercent: 1, ramUsageBytes: 2 * 1024 ** 3 }),
            testApp("busy", { cpuUsagePercent: 20 }),
        ];
        expect(busiestApps(apps).map(({ appId }) => appId)).toEqual(["busy", "heavy", "quiet"]);
    });

    it("lists an App not measured yet last, whatever its figures", () => {
        const apps = [
            testApp("new", { measured: false, cpuUsagePercent: 0 }),
            testApp("quiet", { cpuUsagePercent: 0 }),
        ];
        expect(busiestApps(apps).map(({ appId }) => appId)).toEqual(["quiet", "new"]);
    });

    it("keeps an App's own Volumes and sums them beside the heading", () => {
        const volumes = ownVolumes([testVolume("a"), testVolume("b"), testVolume("shared", { isBaseVolume: false })]);
        expect(volumes.map(({ volumeId }) => volumeId)).toEqual(["a", "b"]);
        expect(volumesCount(volumes)).toBe("8 of 40 GB · 2 Volumes");
        expect(volumesCount([])).toBeUndefined();
    });
});
