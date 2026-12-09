import { enumLabel } from "./enum-label.utils";

it("formats internal states and roles as sentence-case labels", () => {
    expect(enumLabel("HIGH_AVAILABILITY")).toBe("High availability");
    expect(enumLabel("PREPARING")).toBe("Preparing");
    expect(enumLabel("platform_admin")).toBe("Platform admin");
    expect(enumLabel("")).toBe("");
});
