import { diskUsage } from "./disk-usage.utils";

const GB = 1024 ** 3;

it("reads Servers' disks as what is used of their summed size", () => {
    expect(diskUsage({ diskUsageAbsolut: 48 * GB, diskUsageCapacity: 96 * GB })).toEqual({
        used: 48 * GB,
        capacity: 96 * GB,
        usedPercent: 50,
    });
    expect(
        diskUsage(
            { diskUsageAbsolut: 43 * GB, diskUsageCapacity: 193 * GB },
            { diskUsageAbsolut: 46 * GB, diskUsageCapacity: 96 * GB },
        ).usedPercent,
    ).toBeCloseTo((89 / 289) * 100);
    expect(diskUsage({})).toEqual({ used: 0, capacity: 0, usedPercent: 0 });
});
