import { router } from "./router";

/** The route a path opens, and the IDs it names. */
function routeOf(path: string) {
    const [, params, route] = router.getMatchedRoutes(path);
    return { route: route?.id, params: { ...params } };
}

describe("the dashboard's routes", () => {
    it("ranks static top-level routes before a Project's", () => {
        expect(routeOf("/compute").route).toBe("/compute");
        expect(routeOf("/settings/account").route).toBe("/settings/account");
        expect(routeOf("/deployments").route).toBe("/deployments");
        expect(routeOf("/compute/c-1").route).toBe("/compute/$computeId");
        expect(routeOf("/dev/reference/canvas").route).toBe("/dev/reference/$screen");
        expect(routeOf("/operator/users/u-1").route).toBe("/operator/console/users/$userId");
    });

    it("opens a Project, an Environment's canvas and an App by their IDs", () => {
        expect(routeOf("/p-1")).toEqual({ route: "/$projectId", params: { projectId: "p-1" } });
        expect(routeOf("/p-1/e-1")).toEqual({
            route: "/$projectId/$environmentId",
            params: { projectId: "p-1", environmentId: "e-1" },
        });
        expect(routeOf("/p-1/e-1/a-1/settings")).toEqual({
            route: "/$projectId/$environmentId/$appId/$tab",
            params: { projectId: "p-1", environmentId: "e-1", appId: "a-1", tab: "settings" },
        });
        expect(routeOf("/p-1/e-1/a-1").route).toBe("/$projectId/$environmentId/$appId");
    });

    it("opens a Stack under stacks, before an App's tab", () => {
        expect(routeOf("/p-1/e-1/stacks/s-1")).toEqual({
            route: "/$projectId/$environmentId/stacks/$stackId",
            params: { projectId: "p-1", environmentId: "e-1", stackId: "s-1" },
        });
        expect(routeOf("/p-1/e-1/stacks/s-1/plan").params).toEqual({
            projectId: "p-1",
            environmentId: "e-1",
            stackId: "s-1",
            tab: "plan",
        });
    });
});
