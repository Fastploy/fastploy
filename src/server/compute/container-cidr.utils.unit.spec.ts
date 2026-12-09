import { ContainerCidrUtils } from "./container-cidr.utils";

describe("ContainerCidrUtils.firstFreeSubnet", () => {
    it("gives the first Server the range's first /23", () => {
        expect(ContainerCidrUtils.firstFreeSubnet([])).toBe("10.42.0.0/23");
        expect(ContainerCidrUtils.firstFreeSubnet([null])).toBe("10.42.0.0/23");
    });

    it("takes the lowest /23 no Server holds, reusing a gap", () => {
        expect(ContainerCidrUtils.firstFreeSubnet(["10.42.0.0/23", "10.42.2.0/23"])).toBe("10.42.4.0/23");
        expect(ContainerCidrUtils.firstFreeSubnet(["10.42.0.0/23", "10.42.4.0/23"])).toBe("10.42.2.0/23");
    });

    it("has none left once 128 Servers hold one", () => {
        const all = Array.from({ length: 128 }, (_, index) => `10.42.${2 * index}.0/23`);
        expect(all.at(-1)).toBe("10.42.254.0/23");
        expect(ContainerCidrUtils.firstFreeSubnet(all)).toBeUndefined();
    });
});
