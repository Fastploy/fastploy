import { isPlatformRole } from "./platform-role.utils";

it("recognizes only explicit global roles", () => {
    expect(isPlatformRole("platform_owner")).toBe(true);
    expect(isPlatformRole("platform_operator")).toBe(true);
    expect(isPlatformRole("admin")).toBe(false);
    expect(isPlatformRole("user")).toBe(false);
});
