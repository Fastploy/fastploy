import { BUILD_RESOURCE_DEFAULTS, buildSettingsZodModel } from "./build-settings.model";

describe("Build resource budgets", () => {
    it.each([undefined, "", null])("keeps finite budgets when fields are cleared to %s", (blank) => {
        expect(
            buildSettingsZodModel.parse({
                memoryLimit: blank,
                memoryReservation: blank,
                cpuLimit: blank,
                cpuReservation: blank,
            }),
        ).toEqual(BUILD_RESOURCE_DEFAULTS);
    });
    it.each([0, -1, "0", "-1"])("rejects an unlimited or negative budget %s", (value) => {
        expect(buildSettingsZodModel.safeParse({ memoryLimit: value }).success).toBe(false);
    });
    it("rejects requests above limits", () => {
        expect(buildSettingsZodModel.safeParse({ memoryReservation: 4096, memoryLimit: 2048 }).success).toBe(false);
        expect(buildSettingsZodModel.safeParse({ cpuReservation: 2001, cpuLimit: 2000 }).success).toBe(false);
    });
});
