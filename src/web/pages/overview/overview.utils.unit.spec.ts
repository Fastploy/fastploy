import { AlertKind } from "@prisma/client";
import {
    alertRank,
    alertTone,
    appsByEnvironment,
    attentionItems,
    computeRollup,
    countStates,
    failedAppsToList,
    failureReasons,
    groupDeployments,
    lastDeployedByProject,
    lastDeployment,
    latestDeployments,
    type OverviewAlert,
    type OverviewDeployment,
    overviewAnswer,
    projectFacts,
    projectsByAttention,
    type StateCounts,
    shippedChange,
    subjectParts,
} from "./overview.utils";

const counts = (states: Partial<StateCounts>): StateCounts => ({
    running: 0,
    busy: 0,
    failed: 0,
    stopped: 0,
    unknown: 0,
    checking: 0,
    ...states,
});

it("counts the states Overview shows", () => {
    expect(countStates(["running", "running", "failed"])).toEqual(counts({ running: 2, failed: 1 }));
});

it("answers whether anything is broken, failures first and never red while loading", () => {
    expect(overviewAnswer(0, counts({}))).toEqual({ title: "No Apps yet", tone: "neutral" });
    expect(overviewAnswer(20, counts({ checking: 20 }))).toEqual({ title: "Checking 20 Apps", tone: "neutral" });
    // Apps whose Compute cannot be reached answered: they never read "Checking" forever.
    expect(overviewAnswer(10, counts({ unknown: 10 }))).toEqual({ title: "Can't reach 10 Apps", tone: "neutral" });
    expect(overviewAnswer(10, counts({ unknown: 3, running: 7 }))).toEqual({
        title: "Can't reach 3 of 10 Apps",
        tone: "neutral",
    });
    expect(overviewAnswer(20, counts({ running: 18, busy: 1, failed: 1 }))).toEqual({
        title: "1 of 20 Apps failed",
        tone: "danger",
    });
    expect(overviewAnswer(20, counts({ running: 19, busy: 1 }))).toEqual({
        title: "1 of 20 Apps deploying",
        tone: "info",
    });
    expect(overviewAnswer(20, counts({ running: 20 }))).toEqual({ title: "All 20 Apps are running", tone: "success" });
    expect(overviewAnswer(1, counts({ running: 1 }))).toEqual({ title: "Your App is running", tone: "success" });
    expect(overviewAnswer(20, counts({ running: 18, stopped: 2 }))).toEqual({
        title: "18 of 20 Apps running",
        tone: "neutral",
    });
});

it("says what a Deployment shipped: its commit's message and SHA, or its image, short with the whole one kept", () => {
    expect(shippedChange({ title: "Add the cart", source: "0123456", image: null })).toEqual({
        title: "Add the cart",
        whole: "Add the cart",
        source: "0123456",
    });
    const image = "ghcr.io/acme/web:7f3c9e0b1a2d4c5e6f708192a3b4c5d6e7f80912";
    // Its name already has the tag.
    expect(shippedChange({ title: null, source: "7f3c9e0", image })).toEqual({
        title: "web:7f3c9e0",
        whole: image,
        source: undefined,
    });
    expect(shippedChange({ title: null, source: "0123456", image: null })).toEqual({
        title: undefined,
        whole: undefined,
        source: "0123456",
    });
});

it("merges what is wrong per App, worst first, and adds failed Apps that no Alert names", () => {
    const failure = {
        id: "d1",
        appId: "api",
        status: "ERROR",
        errorMessage: "Port 80, not 8080.",
        createdAt: "2026-09-16T11:00:00.000Z",
    } as OverviewDeployment;
    const openedAt = new Date("2026-09-16T10:00:00Z");
    const apps = [
        {
            id: "worker",
            name: "worker",
            environmentId: "env-1",
            environmentName: "Production",
            projectId: "shop",
            projectName: "Shop",
            appType: "APP" as const,
            iconSource: null,
        },
        {
            id: "api",
            name: "api",
            environmentId: "env-2",
            environmentName: "staging",
            projectId: "shop",
            projectName: "Shop",
            appType: "APP" as const,
            iconSource: null,
        },
    ];
    const alert = (
        id: string,
        kind: OverviewAlert["kind"],
        subjectName: string,
        path: string,
        appId: string | null,
        detail = "",
    ) => ({ id, kind, subjectName, detail, path, appId, openedAt });
    const items = attentionItems(
        [
            alert("a1", "BACKUP_OVERDUE", "Nightly", "/backups", null),
            alert("a2", "DEPLOYMENT_FAILED", "worker (Shop · Production)", "/shop/env-1/worker/deployments", "worker"),
            alert(
                "a3",
                "REPLICA_CRASH_LOOP",
                "worker (Shop · Production)",
                "/shop/env-1/worker",
                "worker",
                "Exit code 1.",
            ),
            alert("a4", "VOLUME_FULL", "/data of worker", "/shop/env-1/worker/storage", "worker", "91% is used."),
            alert("a5", "VOLUME_FULL", "/data of gone", "/shop/env-9/gone/storage", "gone"),
        ],
        apps,
        new Set(["worker", "api"]),
        (appId) => (appId === failure.appId ? failure : undefined),
    );

    expect(items).toEqual([
        {
            id: "worker",
            reasons: ["Replicas keep crashing", "Deployment failed"],
            subject: "worker · Shop · Production",
            detail: "Exit code 1.",
            href: "/shop/env-1/worker",
            logsHref: "/shop/env-1/worker/overview",
            alertIds: ["a3", "a2"],
            tone: "danger",
            at: openedAt,
        },
        {
            id: "api",
            reasons: ["Failed"],
            subject: "api · Shop · Staging",
            detail: "Port 80, not 8080.",
            href: "/shop/env-2/api/deployments",
            logsHref: "/deployments/d1",
            alertIds: [],
            tone: "danger",
            at: "2026-09-16T11:00:00.000Z",
        },
        {
            id: "subject:worker//data of worker",
            reasons: ["Volume almost full"],
            subject: "/data of worker · Shop · Production",
            detail: "91% is used.",
            href: "/shop/env-1/worker/storage",
            logsHref: undefined,
            alertIds: ["a4"],
            tone: "warning",
            at: openedAt,
        },
        {
            id: "subject:gone//data of gone",
            reasons: ["Volume almost full"],
            subject: "/data of gone",
            detail: undefined,
            href: "/shop/env-9/gone/storage",
            logsHref: undefined,
            alertIds: ["a5"],
            tone: "warning",
            at: openedAt,
        },
        {
            id: "subject:/Nightly",
            reasons: ["Backups overdue"],
            subject: "Nightly",
            detail: undefined,
            href: "/backups",
            logsHref: undefined,
            alertIds: ["a1"],
            tone: "warning",
            at: openedAt,
        },
    ]);
});

it("gives each App's newest failure its reason once, first line only", () => {
    const deployment = (id: string, appId: string, status: string, errorMessage: string | null) =>
        ({ id, appId, status, errorMessage }) as OverviewDeployment;
    const reasons = failureReasons([
        deployment("1", "api", "ERROR", "Port 80, not 8080.\nstack trace"),
        deployment("2", "api", "ERROR", "Port 80, not 8080."),
        deployment("3", "web", "APPLIED", null),
        deployment("4", "web", "ERROR", null),
    ]);
    expect([...reasons]).toEqual([["1", "Port 80, not 8080."]]);
});

const project = (id: string, appIds: string[], environmentIds = ["env-1"]) => ({
    id,
    name: id,
    apps: appIds.map((appId, index) => ({
        id: appId,
        name: appId,
        environmentId: environmentIds[index % environmentIds.length],
        environmentName: environmentIds[index % environmentIds.length],
        appType: "APP",
        iconSource: null,
    })),
});

it("puts Projects with a failed App first, then the one deployed last, then the largest", () => {
    const sorted = projectsByAttention(
        [
            project("small", ["a"]),
            project("large", ["b", "c", "d"]),
            project("failing", ["e"]),
            project("deployed", ["f"]),
        ],
        (appId) => (appId === "e" ? "failed" : "running"),
        new Map([["deployed", "2026-09-16T11:00:00.000Z"]]),
    );
    expect(sorted.map(({ id }) => id)).toEqual(["failing", "deployed", "large", "small"]);
});

it("counts a Project's Apps and the Environments that hold them", () => {
    expect(projectFacts(project("shop", ["web", "api", "worker"], ["env-1", "env-2"]))).toBe("3 Apps · 2 Environments");
    expect(projectFacts(project("blog", ["site"]))).toBe("1 App · 1 Environment");
    expect(projectFacts(project("empty", []))).toBe("No Apps yet");
});

it("knows when a Project last deployed only from the recent Deployments, by their stored status", () => {
    const deployment = (id: string, appId: string, projectId: string, status: string, createdAt: string) =>
        ({ id, appId, projectId, status, createdAt }) as OverviewDeployment;
    const deployments = [
        // A request a newer one replaced before it ran, or one cancelled, was not a deploy.
        deployment("0", "api", "shop", "SUPERSEDED", "2026-09-16T12:30:00.000Z"),
        deployment("1", "api", "shop", "ERROR", "2026-09-16T12:00:00.000Z"),
        deployment("2", "web", "shop", "APPLIED", "2026-09-16T11:00:00.000Z"),
        deployment("3", "site", "blog", "CANCELLED", "2026-09-16T09:30:00.000Z"),
        deployment("4", "site", "blog", "BUILDING", "2026-09-16T09:00:00.000Z"),
        deployment("5", "site", "blog", "APPLIED", "2026-09-16T08:00:00.000Z"),
    ];
    expect([...lastDeployedByProject(deployments)]).toEqual([
        ["shop", "2026-09-16T12:00:00.000Z"],
        ["blog", "2026-09-16T09:00:00.000Z"],
    ]);
    expect(lastDeployment(deployments)?.id).toBe("1");
    expect(lastDeployment([deployments[0], deployments[3]])).toBeUndefined();
    expect([...latestDeployments(deployments)].map(([appId, { id }]) => [appId, id])).toEqual([
        ["api", "0"],
        ["web", "2"],
        ["site", "3"],
    ]);
});

it("names a subject and where it sits, whether the Overview or the Alert wrote it", () => {
    expect(subjectParts("api · Shop · Production")).toEqual({ name: "api", context: "Shop · Production" });
    expect(subjectParts("api (Shop · Production)")).toEqual({ name: "api", context: "Shop · Production" });
    expect(subjectParts("Nightly")).toEqual({ name: "Nightly", context: "" });
});

it("lists a failed App on its own only while none of its open Alerts was read", () => {
    const read = [
        { kind: "APP_NOT_RUNNING" as const, appId: "api" },
        // A Volume's Alert is about the Volume, not its App as a whole.
        { kind: "VOLUME_FULL" as const, appId: "worker" },
    ];
    expect([...failedAppsToList(["api", "worker", "web"], read)]).toEqual(["worker", "web"]);
});

it("groups a Project's Apps by Environment in the order they appear", () => {
    const apps = [
        { id: "1", name: "web", environmentId: "env-1", environmentName: "Production" },
        { id: "2", name: "web", environmentId: "env-2", environmentName: "Staging" },
        { id: "3", name: "api", environmentId: "env-1", environmentName: "Production" },
    ].map((app) => ({ ...app, appType: "APP", iconSource: null }));
    expect(appsByEnvironment(apps)).toEqual([
        { environmentId: "env-1", environmentName: "Production", apps: [apps[0], apps[2]] },
        { environmentId: "env-2", environmentName: "Staging", apps: [apps[1]] },
    ]);
});

it("puts one push's Apps on one row, and keeps apart other sources, statuses, repeats and later pushes", () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 9, 27, 12, minutes)).toISOString();
    const deployment = (
        id: string,
        appId: string,
        overrides: Partial<OverviewDeployment> = {},
    ): OverviewDeployment => ({
        id,
        appId,
        appName: appId,
        projectId: "shop",
        projectName: "Voiceover",
        environmentId: "env-1",
        environmentName: "Production",
        status: "APPLIED",
        source: "b59c7bf",
        title: null,
        image: null,
        errorMessage: null,
        createdAt: at(30),
        ...overrides,
    });
    const groups = groupDeployments([
        deployment("d1", "web"),
        deployment("d2", "engine", { createdAt: at(28) }),
        deployment("d3", "web", { createdAt: at(27) }),
        deployment("d4", "engine", { source: "e2ee89f", createdAt: at(26) }),
        deployment("d5", "web", { source: "e2ee89f", status: "ERROR", createdAt: at(25) }),
        deployment("d6", "api", { source: null, createdAt: at(24) }),
        deployment("d7", "db", { source: null, createdAt: at(24) }),
        deployment("d8", "worker", { source: "e2ee89f", status: "ERROR", createdAt: at(1) }),
    ]);
    expect(groups.map(({ deployments }) => deployments.map(({ id }) => id))).toEqual([
        ["d1", "d2"],
        ["d3"],
        ["d4"],
        ["d5"],
        ["d6"],
        ["d7"],
        ["d8"],
    ]);
});

it("ends a Compute card on its status, or the Server furthest past a usage level", () => {
    const compute = (
        status: string,
        servers: { name: string; cpuPercent?: number; ramPercent?: number; diskPercent?: number }[],
    ) => ({ id: "c", name: "Falkenstein", status, servers }) as Parameters<typeof computeRollup>[0];
    expect(
        computeRollup(compute("READY", [{ name: "fsn-1", cpuPercent: 31, ramPercent: 58, diskPercent: 42 }])),
    ).toEqual({
        text: "Connected",
        tone: "ok",
    });
    expect(
        computeRollup(
            compute("READY", [
                { name: "fsn-1", cpuPercent: 79, ramPercent: 58, diskPercent: 42 },
                { name: "fsn-3", cpuPercent: 12, ramPercent: 33, diskPercent: 86 },
            ]),
        ),
    ).toEqual({ text: "fsn-1 CPU 79%", tone: "warn" });
    expect(computeRollup(compute("READY", [{ name: "fsn-3", ramPercent: 72, diskPercent: 93 }]))).toEqual({
        text: "fsn-3 disk 93%",
        tone: "danger",
    });
    expect(computeRollup(compute("UNREACHABLE", [{ name: "fsn-3", diskPercent: 93 }]))).toEqual({
        text: "Needs attention",
        tone: "danger",
    });
    expect(computeRollup(compute("CONNECTING", []))).toEqual({ text: "Setup pending", tone: "warn" });
});

it("ranks every Alert kind, and colours usage past its level amber", () => {
    for (const kind of Object.values(AlertKind)) expect(alertRank(kind), kind).toBeGreaterThanOrEqual(0);
    const usage: AlertKind[] = [
        "SERVER_CPU_HIGH",
        "SERVER_MEMORY_HIGH",
        "SERVER_DISK_HIGH",
        "APP_CPU_HIGH",
        "APP_MEMORY_HIGH",
        "APP_SERVER_ERRORS",
        "APP_SLOW_RESPONSES",
    ];
    expect(usage.map(alertTone)).toEqual(usage.map(() => "warning"));
    expect(alertTone("DEPLOYMENT_FAILED")).toBe("danger");
});
