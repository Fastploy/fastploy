vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);

import type { UserSession } from "@/shared/model/sim-session.model";

/** The signed-in member every page and action of this spec sees. */
const auth = vi.hoisted(() => ({ session: undefined as UserSession | undefined }));
vi.mock("@/server/auth/better-auth", () => ({ auth: { api: { getSession: async () => ({}) } } }));
vi.mock("@/server/auth/user-session.service", () => ({
    default: {
        readFromDatabase: async () => ({ session: {}, setCookie: [] }),
        getFromSession: async () => auth.session,
        toIdentity: async () => auth.session,
    },
}));

// GitHub, the Servers and the Stack runner are what these mocks stand in for; every row is real.
const github = vi.hoisted(() => ({ file: "", state: "open" as "open" | "closed", head: "c".repeat(40) }));
vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({ default: { run: vi.fn(), reconcile: vi.fn() } }));
vi.mock("@/server/deployments/deployment.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return { default: Object.assign(Object.create(original.default), { createDeployment: vi.fn() }) };
});
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: {
        setOwnerAppId: vi.fn(),
        catchErrosAndLog: vi.fn(async (_id: string, fn: () => Promise<unknown>) => fn()),
    },
    dlog: vi.fn(),
}));
vi.mock("@/server/connections/github-app.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return {
        default: Object.assign(Object.create(original.default), {
            assertRepositorySelection: vi.fn(async () => ({})),
            readRepositoryFile: vi.fn(async (_organizationId: string, _selection: unknown, ref: string) => ({
                content: github.file,
                commitSha: ref.length === 40 ? ref : "b".repeat(40),
                path: "fastploy.yaml",
            })),
            createCheckRun: vi.fn(async () => undefined),
            sameFolders: vi.fn(async () => false),
            getPullRequest: vi.fn(async () => ({
                state: github.state,
                head: { sha: github.head, ref: "feature/checkout" },
            })),
        }),
    };
});

import type { Server } from "node:http";
import { appApiAs } from "@/__tests__/app-api-test.utils";
import { startFakeRegistry } from "@/__tests__/fake-registry.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appVariablesService from "@/server/apps/app-variables.service";
import githubDeploymentService from "@/server/connections/github-deployment.service";
import githubWebhookService from "@/server/connections/github-webhook.service";
import notificationService from "@/server/platform/notification.service";
import environmentPreviewService from "@/server/stacks/file/environment-preview.service";
import fileStackService from "@/server/stacks/file/file-stack.service";
import { appContracts } from "@/shared/contracts/app";
import type { AppResourceLimitsModel } from "@/shared/model/app-resource-limits.model";

/** The Projects and canvas routes, and adding Apps, as the signed-in owner calls them. */
const api = appApiAs(() => auth.session);
const createAppFromTemplate = (projectId: string, environmentId: string, templateName: string) =>
    api.call(
        api.client.call(appContracts.createAppsFromTemplate, {
            params: { projectId },
            body: { environmentId, templateName },
        }),
    );
const createAppFromQuickSource = async (
    projectId: string,
    environmentId: string,
    source: { kind: "image"; containerImageSource: string },
) => {
    const result = await api.call(
        api.client.call(appContracts.createAppFromQuickSource, {
            params: { projectId },
            body: { environmentId, source },
        }),
    );
    return { ...result, data: result.data?.appId };
};

/**
 * The most SQL statements each operation may send, measured once its repeated and per-item reads were batched.
 * Raising one needs a reason in the change that does; an N+1 read fails here first.
 */
const BUDGETS = {
    // Whether the database gets Continuous Backups beside its daily ones is two reads, for each App made.
    "add template PostgreSQL": 54,
    "add template Redis": 48,
    "add image App": 34,
    "save App resource limits": 9,
    // Through /api/app, which records the deploy in Activity.
    "deploy App": 48,
    // The cards' facts about every App (logo, reach, newest Deployment) are one more read; the preview's connections,
    // read as the canvas reads them (the Apps with their Stack names, and the shared variables), are three.
    "Projects page": 8,
    "project canvas": 43,
    // Connects to reads the Environment's connections as the canvas does: three reads.
    "App page": 50,
    "Deployments page": 9,
    "Compute page": 5,
    "link file Stack": 3,
    "plan file Stack": 24,
    "apply file Stack, creating its services": 131,
    "apply file Stack, deploying them": 113,
    "open preview": 363,
    "refresh preview": 189,
    "close preview": 15,
};
type Operation = keyof typeof BUDGETS;

/**
 * Work the measured operations start without waiting for it (`void ...`): reporting a Deployment to GitHub, telling
 * Notification Webhooks it finished, and retrying a preview that waited for a secret. Each call's promise is kept until
 * it settles, so an operation is measured only once the work the one before it started has finished, however slow the
 * machine is. Work an operation starts waits until it has been measured, so its statements never count towards the
 * operation's however fast it starts.
 */
const background = new Set<Promise<unknown>>();
let measured: Promise<void> = Promise.resolve();

function trackBackgroundWork<Service extends object, Method extends keyof Service & string>(
    service: Service,
    method: Method,
) {
    const original = (service[method] as (...args: unknown[]) => Promise<unknown>).bind(service);
    vi.spyOn(service, method as never).mockImplementation(((...args: unknown[]) => {
        const work = measured.then(() => original(...args));
        background.add(work);
        const forget = () => background.delete(work);
        work.then(forget, forget);
        return work;
    }) as never);
}

/** Waits until the background work the operations so far started has finished, including work it started in turn. */
async function settle() {
    while (background.size > 0) await Promise.allSettled([...background]);
}

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

const stackFile = `version: 1
services:
  web:
    image: acme/whoami:v1.11.0
    port: 80
    public: false
    env:
      DATABASE_URL: ${ref("db.DATABASE_URL")}
    secrets: [STRIPE_KEY]
  db:
    database: postgres
    volume: 10GB
`;

/** How many statements of each kind and table, most first, so a failure says what grew. */
function shapes(queries: string[]) {
    const counts = new Map<string, number>();
    for (const query of queries) {
        const verb = query.trimStart().split(/\s/)[0].toUpperCase();
        const table = /(?:FROM|INTO|UPDATE)\s+"public"\."(\w+)"/i.exec(query)?.[1] ?? "";
        const shape = `${verb} ${table}`.trim();
        counts.set(shape, (counts.get(shape) ?? 0) + 1);
    }
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([shape, count]) => `${count}x ${shape}`)
        .join(", ");
}

const resourceLimits = {
    memoryReservation: null,
    memoryLimit: null,
    cpuReservation: null,
    cpuLimit: null,
    replicas: 2,
    autoscalingEnabled: false,
    autoscalingMinReplicas: 1,
    autoscalingMaxReplicas: 3,
    autoscalingCpuUtilization: 80,
    availabilityMode: "STANDARD",
} as unknown as AppResourceLimitsModel;

describe("the database round trips of what people do", () => {
    const ctx = createPrismaTestContext("query-budgets");
    let registry: Server;
    beforeAll(async () => {
        registry = await startFakeRegistry({
            hosts: {
                "registry-1.docker.io": {
                    repositories: {
                        "acme/whoami": { tags: { "v1.11.0": { ports: ["80/tcp"] } } },
                        "library/nginx": { tags: { alpine: { ports: ["80/tcp"] } } },
                    },
                },
            },
        });
    });
    afterAll(() => registry.close());
    let organizationId: string;
    let projectId: string;
    let environmentId: string;
    beforeEach(async () => {
        trackBackgroundWork(githubDeploymentService, "reportAppDeployment");
        trackBackgroundWork(githubDeploymentService, "reportStackDeployment");
        trackBackgroundWork(notificationService, "deploymentFinished");
        trackBackgroundWork(environmentPreviewService, "retryWaiting");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.app");
        vi.stubEnv("FP_ENCRYPTION_KEY", "k".repeat(64));
        github.file = stackFile;
        github.state = "open";
        github.head = "c".repeat(40);
        const { organization, compute } = await createTestOrganizationAndCompute("budget");
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        organizationId = organization.id;
        projectId = project.id;
        environmentId = environment.id;
        auth.session = {
            userId: "user-1",
            email: "owner@shop.test",
            organizationId,
            organizationRole: "owner",
        } as UserSession;
    });
    afterEach(async () => {
        await settle();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    /** Runs the operation and holds it to its budget; returns its result and how many statements it sent. */
    const deploy = (appId: string) => api.client.call(appContracts.deployApp, { params: { appId }, body: {} });

    async function withinBudget<T>(operation: Operation, run: () => Promise<T>) {
        await settle();
        const { promise, resolve } = Promise.withResolvers<void>();
        measured = promise;
        const { result, queries } = await ctx.recordQueries(run).finally(resolve);
        expect(queries.length, `${operation}: ${shapes(queries)}`).toBeLessThanOrEqual(BUDGETS[operation]);
        return { result, count: queries.length };
    }

    it.each(["PostgreSQL", "Redis"] as const)(
        "adds the %s template, next to one added before, within its budget",
        async (name) => {
            await createAppFromTemplate(projectId, environmentId, name);
            const { result } = await withinBudget(`add template ${name}`, () =>
                createAppFromTemplate(projectId, environmentId, name),
            );
            expect(result.status).toBe("success");
        },
    );

    it("adds an App, saves its settings and deploys it within their budgets", async () => {
        await createAppFromTemplate(projectId, environmentId, "PostgreSQL");
        const added = await withinBudget("add image App", () =>
            createAppFromQuickSource(projectId, environmentId, { kind: "image", containerImageSource: "nginx:alpine" }),
        );
        expect(added.result.status).toBe("success");
        const appId = added.result.data as string;
        const saved = await withinBudget("save App resource limits", () =>
            api.call(api.client.call(appContracts.saveAppResourceLimits, { params: { appId }, body: resourceLimits })),
        );
        expect(saved.result.status).toBe("success");
        const deployed = await withinBudget("deploy App", () => deploy(appId));
        expect(deployed.result.deploymentId).toEqual(expect.any(String));
    });

    it("loads the dashboard's pages within their budgets, however many Apps there are", async () => {
        await createAppFromTemplate(projectId, environmentId, "PostgreSQL");
        const added = await createAppFromQuickSource(projectId, environmentId, {
            kind: "image",
            containerImageSource: "nginx:alpine",
        });
        const appId = added.data as string;
        await deploy(appId);
        const pages = async () => [
            (await withinBudget("Projects page", () => api.client.call(appContracts.listProjects))).count,
            (
                await withinBudget("project canvas", () =>
                    api.client.call(appContracts.getProjectCanvas, { params: { projectId }, query: {} }),
                )
            ).count,
            (
                await withinBudget("App page", () =>
                    Promise.all([
                        api.client.call(appContracts.getApp, { params: { appId } }),
                        api.client.call(appContracts.getAppSettings, { params: { appId } }),
                    ]),
                )
            ).count,
            (
                await withinBudget("Deployments page", () =>
                    Promise.all([
                        api.client.call(appContracts.listDeployments, { query: { limit: 100 } }),
                        api.client.call(appContracts.listBuilds),
                    ]),
                )
            ).count,
            (await withinBudget("Compute page", () => api.client.call(appContracts.listComputes))).count,
        ];
        const fewApps = await pages();

        await createAppFromTemplate(projectId, environmentId, "MySQL");
        for (const image of ["nginx:alpine", "acme/whoami:v1.11.0"]) {
            const app = await createAppFromQuickSource(projectId, environmentId, {
                kind: "image",
                containerImageSource: image,
            });
            await deploy(app.data as string);
        }
        expect(await pages()).toEqual(fewApps);
    });

    it("links, plans and applies a fastploy.yaml, then opens, refreshes and closes a preview within their budgets", async () => {
        const client = ctx.getDataAccess().client;
        const installation = await client.gitHubAppInstallation.create({
            data: {
                organizationId,
                installationId: String(Math.floor(Math.random() * 1e9)),
                accountLogin: "acme",
                accountType: "Organization",
                repositorySelection: "selected",
                permissions: {},
            },
        });
        const { result: stack } = await withinBudget("link file Stack", () =>
            fileStackService.link(organizationId, {
                projectId,
                environmentId,
                githubAppInstallationId: installation.id,
                githubRepositoryId: "42",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "shop",
                gitBranch: "main",
            }),
        );
        const { result: plan } = await withinBudget("plan file Stack", () =>
            fileStackService.planFromGitHub(organizationId, stack.id),
        );
        const created = await withinBudget("apply file Stack, creating its services", () =>
            fileStackService.apply(organizationId, plan.id),
        );
        expect(created.result.waitingForSecrets).toBe(true);
        const web = await client.app.findFirstOrThrow({ where: { environmentId, name: "web" } });
        await appVariablesService.setValues(web.id, { STRIPE_KEY: "sk_live" });
        await appVariablesService.setValues(web.id, { STRIPE_KEY: "sk_test" }, "preview");
        const { result: again } = await withinBudget("plan file Stack", () =>
            fileStackService.planFromGitHub(organizationId, stack.id),
        );
        const deployed = await withinBudget("apply file Stack, deploying them", () =>
            fileStackService.apply(organizationId, again.id),
        );
        expect(deployed.result.stackDeploymentId).toBeDefined();
        await environmentPreviewService.setEnabled(organizationId, stack.id, true);

        const deliver = (deliveryId: string, action: string) =>
            githubWebhookService.handle({
                deliveryId,
                event: "pull_request",
                payload: {
                    action,
                    number: 12,
                    installation: { id: Number(installation.installationId) },
                    pull_request: {
                        title: "Add checkout",
                        head: { ref: "feature/checkout", sha: "a".repeat(40), repo: { full_name: "acme/shop" } },
                        base: { ref: "main", repo: { full_name: "acme/shop", name: "shop", owner: { login: "acme" } } },
                    },
                },
            });
        const opened = await withinBudget("open preview", () => deliver("opened-1", "opened"));
        expect(opened.result).toEqual({ duplicate: false, deployments: 1 });
        const preview = await client.stack.findFirstOrThrow({ where: { previewSourceStackId: stack.id } });
        await client.stackDeployment.updateMany({ where: { stackId: preview.id }, data: { status: "DEPLOYED" } });
        await client.stack.update({ where: { id: preview.id }, data: { lifecycleStatus: "RUNNING" } });
        github.head = "d".repeat(40);
        await withinBudget("refresh preview", () => deliver("synchronize-1", "synchronize"));
        github.state = "closed";
        const closed = await withinBudget("close preview", () => deliver("closed-1", "closed"));
        expect(closed.result).toEqual({ duplicate: false, deployments: 0 });
    }, 60_000);
});
