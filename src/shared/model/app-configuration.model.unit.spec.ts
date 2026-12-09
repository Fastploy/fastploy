import { appConfigurationZodModel } from "./app-configuration.model";

describe("shared App configuration", () => {
    it("preserves field ownership by leaving omitted settings unset", () => {
        expect(appConfigurationZodModel.parse({})).toEqual({});
    });

    it.each(["not-json", "[]", '[""]', '["check", 1]'])("rejects invalid exec command %s", (healthCheckCommand) => {
        expect(appConfigurationZodModel.safeParse({ healthCheckCommand }).success).toBe(false);
    });

    it("accepts a command with literal arguments and an empty argument", () => {
        const healthCheckCommand = '["/bin/check", "", "$VALUE"]';
        expect(appConfigurationZodModel.parse({ healthCheckCommand })).toEqual({ healthCheckCommand });
    });

    it.each([
        { healthCheckHttpPort: 0 },
        { healthCheckTcpPort: 65536 },
        { securityContextRunAsUser: -1 },
        { securityContextFsGroup: -1 },
    ])("rejects invalid runtime settings %j", (configuration) => {
        expect(appConfigurationZodModel.safeParse(configuration).success).toBe(false);
    });
});
