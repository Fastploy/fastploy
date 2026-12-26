import * as fc from "fast-check";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";

/** A DNS label in lowercase: what a private name must be. */
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
/** The longest prefix Fastploy puts before an App ID: a connection pooler's private name. */
const LONGEST_DERIVED_NAME_OVERHEAD = "svc-pgb-".length;

describe("ResourceNameUtils", () => {
    describe("toSnakeCase", () => {
        it("should convert camelCase to snake_case", () => {
            expect(ResourceNameUtils.toSnakeCase("camelCaseString")).toBe("camel_case_string");
        });

        it("should replace spaces with underscores", () => {
            expect(ResourceNameUtils.toSnakeCase("string with spaces")).toBe("string_with_spaces");
        });

        it("should remove non-alphanumeric characters", () => {
            expect(ResourceNameUtils.toSnakeCase("string with-special#chars!")).toBe("string_withspecialchars");
        });

        it("should return the same string if it is already in snake_case", () => {
            expect(ResourceNameUtils.toSnakeCase("already_snake_case")).toBe("already_snake_case");
        });

        it("should return empty string if input is empty", () => {
            expect(ResourceNameUtils.toSnakeCase("")).toBe("");
        });
    });

    describe("toObjectId", () => {
        it("should convert string to object ID format", () => {
            const result = ResourceNameUtils.toObjectId("TestString");
            expect(result).toMatch(/^test-string-[a-f0-9]{8}$/);
        });
    });

    describe("toAppId", () => {
        it("should convert string to app ID format", () => {
            const result = ResourceNameUtils.toAppId("TestApp");
            expect(result).toMatch(/^app-test-app-[a-f0-9]{8}$/);
        });

        it("should trim the string to the max length", () => {
            const longString = "b".repeat(100);
            const result = ResourceNameUtils.toAppId(longString);
            expect(result).toMatch(/^app-b{30}-[a-f0-9]{8}$/);
        });
    });

    describe("toEnvironmentId", () => {
        it("should convert an environment name to an Environment ID", () => {
            const result = ResourceNameUtils.toEnvironmentId("Production");
            expect(result).toMatch(/^env-production-[a-f0-9]{8}$/);
        });
    });

    describe("toPrivateDomain", () => {
        it("should convert app ID to private name format", () => {
            expect(ResourceNameUtils.toPrivateDomain("test_app")).toBe("svc-test_app");
            expect(ResourceNameUtils.toPrivateDomain(ResourceNameUtils.toConnectionPoolerId("a"))).toBe("svc-pgb-a");
        });
    });

    describe("properties", () => {
        it("makes App and Environment IDs DNS labels from any name", async () => {
            await fc.assert(
                fc.property(fc.string({ maxLength: 120 }), (name) => {
                    for (const id of [ResourceNameUtils.toAppId(name), ResourceNameUtils.toEnvironmentId(name)]) {
                        expect(id).toMatch(DNS_LABEL);
                    }
                }),
            );
        });

        it("keeps every name derived from an App ID within 63 characters", async () => {
            // camelCase grows when it becomes snake_case: each lower-to-upper boundary adds an underscore.
            const camelCase = fc
                .array(fc.constantFrom("a", "B", "aB", " "), { maxLength: 40, size: "max" })
                .map((parts) => parts.join(""));
            await fc.assert(
                fc.property(fc.oneof(camelCase, fc.string({ maxLength: 120 })), (name) => {
                    const appId = ResourceNameUtils.toAppId(name);
                    expect(appId.length + LONGEST_DERIVED_NAME_OVERHEAD).toBeLessThanOrEqual(63);
                    expect(ResourceNameUtils.toEnvironmentId(name).length).toBeLessThanOrEqual(63);
                }),
            );
        });

        it("leaves snake_case unchanged when applied twice", async () => {
            await fc.assert(
                fc.property(fc.string(), (text) => {
                    const once = ResourceNameUtils.toSnakeCase(text);
                    expect(ResourceNameUtils.toSnakeCase(once)).toBe(once);
                }),
            );
        });
    });
});
