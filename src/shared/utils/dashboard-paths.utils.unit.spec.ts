import { appPath, environmentPath, projectPath, stackPath } from "./dashboard-paths.utils";

const environment = { projectId: "p-1", environmentId: "e-1" };

describe("dashboard paths", () => {
    it("builds a Project's and an Environment's path", () => {
        expect(projectPath("p-1")).toBe("/p-1");
        expect(environmentPath(environment)).toBe("/p-1/e-1");
    });

    it("builds an App's path, with its tab, a Deployment's log and the full page when given", () => {
        expect(appPath({ ...environment, appId: "a-1" })).toBe("/p-1/e-1/a-1");
        expect(appPath({ ...environment, appId: "a-1", tab: "settings" })).toBe("/p-1/e-1/a-1/settings");
        expect(appPath({ ...environment, appId: "a-1", tab: "deployments", logs: "d 1" })).toBe(
            "/p-1/e-1/a-1/deployments?logs=d+1",
        );
    });

    it("builds a Stack's path under stacks, with its tab when given", () => {
        expect(stackPath({ ...environment, stackId: "s-1" })).toBe("/p-1/e-1/stacks/s-1");
        expect(stackPath({ ...environment, stackId: "s-1", tab: "plan" })).toBe("/p-1/e-1/stacks/s-1/plan");
    });

    it("encodes each ID as one path segment", () => {
        expect(environmentPath({ projectId: "a/b", environmentId: "c?d" })).toBe("/a%2Fb/c%3Fd");
    });
});
