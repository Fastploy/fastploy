import {
    appState,
    appsByEnvironment,
    attentionItems,
    countStates,
    failureReasons,
    groupDeployments,
    type OverviewAlert,
    type OverviewDeployment,
    overviewAnswer,
    projectsByAttention,
    type StateCounts,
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

it("groups live statuses into the states Overview shows", () => {
    expect(
        ["DEPLOYED", "BUILDING", "PENDING", "ERROR", "SHUTDOWN", "UNKNOWN", undefined].map((s) => appState(s as never)),
    ).toEqual(["running", "busy", "busy", "failed", "stopped", "unknown", "checking"]);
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

it("merges what is wrong per App, worst first, and adds failed Apps that no Alert names", () => {
    const failure = {
        id: "d1",
        appId: "api",
        status: "ERROR",
        errorMessage: "Port 80, not 8080.",
    } as OverviewDeployment;
    const apps = [
        {
            id: "worker",
            name: "worker",
            environmentId: "env-1",
            environmentName: "Production",
            projectId: "shop",
            projectName: "Shop",
        },
        {
            id: "api",
            name: "api",
            environmentId: "env-2",
            environmentName: "staging",
            projectId: "shop",
            projectName: "Shop",
        },
    ];
    const alert = (
        id: string,
        kind: OverviewAlert["kind"],
        subjectName: string,
        path: string,
        appId: string | null,
        detail = "",
    ) => ({ id, kind, subjectName, detail, path, appId });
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
        },
        {
            id: "api",
            reasons: ["Failed"],
            subject: "api · Shop · Staging",
            detail: "Port 80, not 8080.",
            href: "/shop/env-2/api/deployments",
            logsHref: "/shop/env-2/api/deployments?logs=d1",
            alertIds: [],
            tone: "danger",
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
        },
    ]);
});

it("gives each App's newest failure its reason once, first line only", () => {
    const deployment = (id: string, appId: string, status: string, errorMessage: string | null) =>
        ({ id, appId, status, errorMessage }) as OverviewDeployment;
    const reasons = failureReasons([
        deployment("1", "api", "ERROR", "Port 80, not 8080.\nstack trace"),
        deployment("2", "api", "ERROR", "Port 80, not 8080."),
        deployment("3", "web", "DEPLOYED", null),
        deployment("4", "web", "ERROR", null),
    ]);
    expect([...reasons]).toEqual([["1", "Port 80, not 8080."]]);
});

it("puts Projects with a failed App first, then the largest", () => {
    const project = (id: string, appIds: string[]) => ({
        id,
        name: id,
        apps: appIds.map((appId) => ({
            id: appId,
            name: appId,
            environmentId: "env-1",
            environmentName: "Production",
        })),
    });
    const sorted = projectsByAttention(
        [project("small", ["a"]), project("large", ["b", "c", "d"]), project("failing", ["e"])],
        (appId) => (appId === "e" ? "failed" : "running"),
    );
    expect(sorted.map(({ id }) => id)).toEqual(["failing", "large", "small"]);
});

it("groups a Project's Apps by Environment in the order they appear", () => {
    const apps = [
        { id: "1", name: "web", environmentId: "env-1", environmentName: "Production" },
        { id: "2", name: "web", environmentId: "env-1", environmentName: "Staging" },
        { id: "3", name: "api", environmentId: "env-1", environmentName: "Production" },
    ];
    expect(appsByEnvironment(apps)).toEqual([
        { environmentName: "Production", apps: [apps[0], apps[2]] },
        { environmentName: "Staging", apps: [apps[1]] },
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
        status: "SUCCESS",
        source: "b59c7bf",
        title: null,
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
