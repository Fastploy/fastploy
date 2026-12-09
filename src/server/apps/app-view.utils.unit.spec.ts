import { createTestApp } from "@/__tests__/app-test.utils";
import type { UserSession } from "@/shared/model/sim-session.model";
import { appForViewer } from "./app-view.utils";

const sessionWith = (permission: "READ" | "READWRITE") =>
    ({
        userId: "user-1",
        organizationId: "org-1",
        userGroup: {
            name: "developer",
            roleProjectPermissions: [
                {
                    projectId: "demo-project",
                    project: { apps: [{ id: "demo-app" }] },
                    roleAppPermissions: [{ appId: "demo-app", permission }],
                },
            ],
        },
    }) as unknown as UserSession;

const headers = JSON.stringify([
    { name: "Authorization", value: "Bearer probe-token" },
    { name: "X-Probe", value: "1" },
]);
const app = createTestApp({
    healthCheckHttpHeadersJson: headers,
    gitUsername: "deploy-bot",
    containerRegistryUsername: "registry-bot",
});

it("shows people who can change the App its header values and usernames", () => {
    expect(appForViewer(sessionWith("READWRITE"), app)).toBe(app);
});

it("shows people who can only read the App header names and whether a username is set", () => {
    const view = appForViewer(sessionWith("READ"), app);

    expect(JSON.parse(view.healthCheckHttpHeadersJson ?? "")).toEqual([
        { name: "Authorization", value: "" },
        { name: "X-Probe", value: "" },
    ]);
    expect(view.gitUsername).toBe("");
    expect(view.containerRegistryUsername).toBe("");
    expect(JSON.stringify(view)).not.toMatch(/probe-token|deploy-bot|registry-bot/);
    expect(view.name).toBe(app.name);
});

it("leaves settings a reader cannot see unset, and hides stored headers it cannot read", () => {
    const reader = sessionWith("READ");
    const unset = appForViewer(reader, { ...app, healthCheckHttpHeadersJson: null, gitUsername: null });
    expect(unset.healthCheckHttpHeadersJson).toBeNull();
    expect(unset.gitUsername).toBeNull();

    expect(appForViewer(reader, { ...app, healthCheckHttpHeadersJson: "token=abc" }).healthCheckHttpHeadersJson).toBe(
        null,
    );
});
