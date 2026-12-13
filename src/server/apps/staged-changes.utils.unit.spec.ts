import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { stagedChanges } from "./staged-changes.utils";

const now = new Date(0);
const port = (id: string, value: number, protocol = "TCP") => ({
    id,
    appId: "demo-app",
    port: value,
    protocol,
    createdAt: now,
    updatedAt: now,
});
const exposure = (id: string, publicPort: number) => ({
    id,
    appId: "demo-app",
    computeId: "compute-1",
    port: 5432,
    publicPort,
    protocol: "TCP",
    keepClientAddress: false,
    createdAt: now,
    updatedAt: now,
});
const volume = (id: string, containerMountPath: string, size = 10_240) =>
    ({
        id,
        appId: "demo-app",
        containerMountPath,
        size,
        sharedAccess: false,
        shareWithOtherApps: false,
        sharedVolumeId: null,
        stackVolumeName: null,
        readOnly: false,
        createdAt: now,
        updatedAt: now,
    }) as AppExecutionModel["appVolumes"][number];
const file = (id: string, containerMountPath: string, content: string) => ({
    id,
    appId: "demo-app",
    containerMountPath,
    content,
    createdAt: now,
    updatedAt: now,
});

const changesOf = (current: AppExecutionModel, previous: AppExecutionModel) =>
    stagedChanges(current, previous).map(({ change }) => change);

describe("stagedChanges", () => {
    it("lists nothing when the saved settings match the running Deployment", () => {
        const app = createTestApp();
        expect(stagedChanges({ ...app, name: "Renamed", updatedAt: new Date() }, app)).toEqual([]);
    });

    it("lists nothing for a setting cleared back to not set or references saved in another order", () => {
        const before = createTestApp({ healthChechHttpGetPath: null });
        before.environment = { ...before.environment, serviceVariables: { db: { HOST: "db", PORT: "5432" } } };
        const after = {
            ...before,
            healthChechHttpGetPath: "",
            environment: { ...before.environment, serviceVariables: { db: { PORT: "5432", HOST: "db" } } },
        };
        expect(stagedChanges(after, before)).toEqual([]);
    });

    it("shows settings old → new in product words and puts back the running value", () => {
        const before = createTestApp({
            cpuLimit: 500,
            memoryLimit: 512,
            replicas: 1,
            inboundTraffic: "ALLOW_ALL",
        });
        const after = {
            ...before,
            cpuLimit: 1000,
            memoryLimit: 2048,
            replicas: 3,
            inboundTraffic: "DENY_ALL",
            availabilityMode: "REQUIRE_SPREADING",
            preDeployBackup: true,
            healthCheckPeriodSeconds: 30,
            autoscalingCpuUtilization: 80,
            containerCommand: "",
        };
        const entries = stagedChanges(after, {
            ...before,
            availabilityMode: "PREFER_SPREADING",
            containerCommand: "node a",
        });
        expect(entries.map(({ change }) => [change.label, change.before, change.after])).toEqual([
            ["Replicas", "1", "3"],
            ["CPU cap", "0.5 cores", "1 cores"],
            ["Memory cap", "512 MB", "2 GB"],
            ["Target CPU use", "70%", "80%"],
            ["Availability", "Prefer spreading", "Require spreading"],
            ["Start command", "node a", "Not set"],
            ["Back up before pre-deploy", "Off", "On"],
            ["Health check interval", "15 s", "30 s"],
            ["Inbound traffic", "Open", "Closed"],
        ]);
        expect(entries[1]).toMatchObject({
            change: { key: "setting:cpuLimit", kind: "changed", discardable: true, destructive: false },
            revert: { kind: "settings", values: { cpuLimit: 500 } },
        });
    });

    it("names how a Replica stops and how often it is checked while starting", () => {
        const before = createTestApp();
        const after = {
            ...before,
            stopSignal: "SIGINT",
            stopGracePeriodSeconds: 90,
            healthCheckStartIntervalSeconds: 2,
        };
        expect(stagedChanges(after, before).map(({ change }) => [change.label, change.before, change.after])).toEqual([
            ["Stop signal", "Not set", "SIGINT"],
            ["Time to stop", "Not set", "90 s"],
            ["Start period interval", "5 s", "2 s"],
        ]);
    });

    it("hides credentials and IDs and puts the whole source back together", () => {
        const before = createTestApp({
            sourceType: "GITHUB",
            gitUrl: "https://github.com/acme/web.git",
            gitBranch: "main",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "web",
            dockerBuildArgs: "TOKEN=old",
        });
        const after = {
            ...before,
            sourceType: "CONTAINER",
            gitUrl: null,
            containerImageSource: "nginx:1.27",
            dockerBuildArgs: "TOKEN=new",
            buildMethod: "DOCKERFILE",
        };
        const entries = stagedChanges(after, before);
        expect(entries.map(({ change }) => [change.label, change.before, change.after])).toEqual([
            ["Source", "GitHub", "Image"],
            ["Image", "Not set", "nginx:1.27"],
            ["Repository", "https://github.com/acme/web.git", "Not set"],
            ["Build", "Automatic build", "Dockerfile"],
            ["Build arguments", undefined, undefined],
        ]);
        expect(JSON.stringify(entries.map(({ change }) => change))).not.toContain("TOKEN");
        expect(entries[1].revert).toEqual({
            kind: "settings",
            values: expect.objectContaining({
                sourceType: "GITHUB",
                containerImageSource: null,
                gitUrl: "https://github.com/acme/web.git",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "web",
            }),
        });
    });

    it("names variables without their values and puts back the running value or removes an added one", () => {
        const before = createTestApp({ variables: { KEEP: "1", EDIT: "old", DROP: "gone" } });
        const after = { ...before, variables: { KEEP: "1", EDIT: "new", ADD: "secret" } };
        const entries = stagedChanges(after, before);
        expect(entries.map(({ change }) => [change.label, change.kind])).toEqual([
            ["Variable ADD", "added"],
            ["Variable DROP", "removed"],
            ["Variable EDIT", "changed"],
        ]);
        expect(JSON.stringify(entries.map(({ change }) => change))).not.toMatch(/secret|old|new|gone/);
        expect(entries.map(({ revert }) => revert)).toEqual([
            { kind: "variable", name: "ADD", value: null },
            { kind: "variable", name: "DROP", value: "gone" },
            { kind: "variable", name: "EDIT", value: "old" },
        ]);
    });

    it("lists shared variables and references as changes this App cannot discard", () => {
        const before = createTestApp();
        before.environment = { ...before.environment, sharedVariables: { REGION: "eu" }, serviceVariables: { db: {} } };
        const after = {
            ...before,
            environment: {
                ...before.environment,
                sharedVariables: { REGION: "us" },
                serviceVariables: { db: { A: "1" } },
            },
        };
        expect(changesOf(after, before)).toEqual([
            expect.objectContaining({ label: "Shared variable REGION", kind: "changed", discardable: false }),
            expect.objectContaining({ label: "Variables from db", kind: "changed", discardable: false }),
        ]);
    });

    it("shows the Zeeli Vault keys and puts back the running choice", () => {
        const before = createTestApp({ vaultSelection: "ALL", vaultKeys: [] });
        expect(
            stagedChanges({ ...before, vaultSelection: "SELECTED", vaultKeys: ["A", "B"] }, before)[0],
        ).toMatchObject({
            change: { label: "Zeeli Vault keys", before: "All keys", after: "A, B" },
            revert: { kind: "vault", vaultSelection: "ALL", vaultKeys: [] },
        });
        const selected = { ...before, vaultSelection: "SELECTED", vaultKeys: ["A", "B"] };
        expect(changesOf({ ...selected, vaultKeys: ["A", "C"] }, selected)[0]).not.toHaveProperty("before");
        expect(changesOf({ ...selected, vaultKeys: ["A", "C"] }, selected)[0].after).toBe("adds C; removes B");
        const none = { ...before, vaultSelection: "NONE" };
        expect(changesOf({ ...before, vaultSelection: "SELECTED" }, none)[0]).toMatchObject({
            before: "None",
            after: "No keys",
        });
    });

    it("shows a list setting by what it adds and removes", () => {
        const before = createTestApp({ buildVariableNames: ["SENTRY_RELEASE"] });
        expect(changesOf({ ...before, buildVariableNames: ["API_URL"] }, before)[0]).toMatchObject({
            label: "Used at build",
            after: "adds API_URL; removes SENTRY_RELEASE",
        });
    });

    it("removes ports added since and adds back a removed port, leaving TCP/UDP ports, which apply when saved", () => {
        const before = createTestApp({ appPorts: [port("p80", 80)], publicPorts: [exposure("e1", 30001)] });
        const after = {
            ...before,
            appPorts: [port("p3000", 3000)],
            publicPorts: [exposure("e2", 30002)],
        };
        expect(stagedChanges(after, before).map(({ change, revert }) => [change.label, change.kind, revert])).toEqual([
            ["Port 3000/TCP", "added", { kind: "deletePort", id: "p3000" }],
            ["Port 80/TCP", "removed", { kind: "addPort", port: 80, protocol: "TCP" }],
        ]);
    });

    it("asks before deleting a Volume added since and leaves removed or resized ones to the next deploy", () => {
        const before = createTestApp({ appVolumes: [volume("v1", "/data"), volume("v2", "/cache", 512)] });
        const after = {
            ...before,
            appVolumes: [
                { ...volume("v1", "/data", 20_480), readOnly: true },
                { ...volume("v3", "/uploads"), sharedAccess: true },
            ],
        };
        expect(changesOf(after, before)).toEqual([
            expect.objectContaining({
                label: "Volume /data",
                kind: "changed",
                before: "/data · 10 GB",
                after: "/data · 20 GB · Read-only",
                discardable: false,
            }),
            expect.objectContaining({
                label: "Volume /uploads",
                kind: "added",
                after: "/uploads · 10 GB · Shared",
                discardable: true,
                destructive: true,
            }),
            expect.objectContaining({ label: "Volume /cache", kind: "removed", discardable: false }),
        ]);
        expect(stagedChanges(after, before)[1].revert).toEqual({ kind: "deleteVolume", id: "v3" });
    });

    it("puts files back by path, never showing their contents", () => {
        const before = createTestApp({
            appFileMounts: [
                file("f1", "/etc/app.conf", "a=1"),
                file("f2", "/etc/gone", "secret"),
                file("f4", "/same", "x"),
            ],
        });
        const after = {
            ...before,
            appFileMounts: [file("f1", "/etc/app.conf", "a=2"), file("f3", "/etc/new", "b"), file("f4", "/same", "x")],
        };
        const entries = stagedChanges(after, before);
        expect(entries.map(({ change, revert }) => [change.label, change.kind, change.destructive, revert])).toEqual([
            [
                "File /etc/app.conf",
                "changed",
                false,
                { kind: "saveFileMount", id: "f1", containerMountPath: "/etc/app.conf", content: "a=1" },
            ],
            ["File /etc/new", "added", true, { kind: "deleteFileMount", id: "f3" }],
            [
                "File /etc/gone",
                "removed",
                false,
                { kind: "saveFileMount", containerMountPath: "/etc/gone", content: "secret" },
            ],
        ]);
        expect(JSON.stringify(entries.map(({ change }) => change))).not.toContain("secret");
    });
});
