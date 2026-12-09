import { appVolumeEditZodModel, rollsWithoutDowntime } from "./volume-edit.model";

const validInput = {
    containerMountPath: "/data",
    size: 30_720,
    sharedAccess: false,
};

describe("volume size input", () => {
    it("takes a whole number of MB up to 1 PB", () => {
        expect(appVolumeEditZodModel.safeParse(validInput).success).toBe(true);
        expect(appVolumeEditZodModel.safeParse({ ...validInput, size: "1536" }).success).toBe(true);
    });

    it.each([0, -1, 0.5, 1_073_741_825])("rejects the size %s MB", (size) => {
        expect(appVolumeEditZodModel.safeParse({ ...validInput, size }).success).toBe(false);
    });
});

describe("rollsWithoutDowntime", () => {
    it("rolls only when every Volume can be mounted by every replica", () => {
        expect(rollsWithoutDowntime([])).toBe(true);
        expect(rollsWithoutDowntime([{ sharedAccess: true }, { sharedAccess: true }])).toBe(true);
        expect(rollsWithoutDowntime([{ sharedAccess: true }, { sharedAccess: false }])).toBe(false);
    });
});
