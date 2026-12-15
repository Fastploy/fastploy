import { ServiceException } from "@/shared/model/service.exception.model";
import type { StackService, StackSpec } from "@/shared/model/stack.model";

const mocks = vi.hoisted(() => ({
    stack: vi.fn(),
    transaction: vi.fn(),
    claim: vi.fn(),
    members: vi.fn(),
    createMember: vi.fn(),
    updateMember: vi.fn(),
    saveApp: vi.fn(),
    lockApps: vi.fn(),
    reserve: vi.fn(),
    volumes: vi.fn(),
    createVolume: vi.fn(),
    ports: vi.fn(),
    release: vi.fn(),
    deployment: vi.fn(),
    run: vi.fn(),
    analyze: vi.fn(),
    readRepositoryFile: vi.fn(),
    stackMembers: vi.fn(),
    assignHostname: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            stack: { findFirst: mocks.stack, updateMany: mocks.claim },
            stackMember: { findMany: mocks.stackMembers },
            $transaction: mocks.transaction,
        },
    },
}));
vi.mock("@/server/utils/crypto.utils", () => ({
    CryptoUtils: { decrypt: (value: string) => value, encrypt: (value: string) => value },
}));
vi.mock("../apps/app.service", () => ({ default: { save: mocks.saveApp } }));
vi.mock("../deployments/app-deployment.service", () => ({
    default: { withMutableApps: mocks.lockApps, reserveInTransaction: mocks.reserve },
}));
vi.mock("./compose-adapter.service", () => ({ default: { analyze: mocks.analyze } }));
vi.mock("../connections/github-app.service", () => ({ default: { readRepositoryFile: mocks.readRepositoryFile } }));
vi.mock("@/server/signals/stack-deployment.signal", () => ({ stackDeploymentSignal: { publish: mocks.run } }));
vi.mock("../domains/app-domain.service", () => ({ default: { assignGeneratedDomain: mocks.assignHostname } }));

import stackService from "./stack.service";

const materialize = (spec: StackSpec) =>
    (
        stackService as unknown as {
            materializeMembers: (tx: unknown, stack: unknown, spec: StackSpec) => Promise<unknown>;
        }
    ).materializeMembers(transaction, importedStack, spec);
const importedStack = {
    id: "stack",
    name: "Stack",
    projectId: "project",
    environmentId: "environment",
    organizationId: "organization",
    configurationMode: "IMPORTED",
    sourceType: "GITHUB",
    githubAppInstallationId: "install",
    githubRepositoryId: "repo",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "source",
    gitBranch: "main",
};

const transaction = {
    stack: { updateMany: mocks.claim },
    stackMember: { findMany: mocks.members, create: mocks.createMember, update: mocks.updateMember },
    appPort: { deleteMany: vi.fn(), createMany: mocks.ports },
    appVolume: { findMany: mocks.volumes, create: mocks.createVolume, updateMany: vi.fn() },
    stackRelease: { aggregate: vi.fn(async () => ({ _max: { version: null } })), create: mocks.release },
    stackDeployment: { create: mocks.deployment },
};
const existing = { id: "member-web", serviceName: "web", appId: "app-web", app: { name: "Custom web name" } };
function service(name: string, overrides: Partial<StackService> = {}): StackService {
    return {
        name,
        image: "ghcr.io/acme/image",
        command: [],
        environment: {},
        environmentSources: {},
        dependsOn: [],
        ports: [],
        volumes: [{ source: "shared", target: "/data", readOnly: false }],
        replicas: 1,
        ...overrides,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.claim.mockResolvedValue({ count: 1 });
    mocks.transaction.mockImplementation(async (operation: (tx: typeof transaction) => Promise<unknown>) =>
        operation(transaction),
    );
    mocks.members.mockResolvedValueOnce([existing]).mockResolvedValue([]);
    mocks.saveApp.mockImplementation(async (data: { id?: string; name: string }) => ({ id: data.id ?? "app-worker" }));
    mocks.updateMember.mockResolvedValue(existing);
    mocks.createMember.mockImplementation(async ({ data }: { data: { appId: string } }) => ({
        id: "new-member",
        appId: data.appId,
    }));
    mocks.volumes.mockResolvedValue([]);
    mocks.createVolume.mockImplementation(async ({ data }: { data: { appId: string } }) => ({
        id: `volume-${data.appId}`,
    }));
    mocks.release.mockResolvedValue({ id: "release" });
    mocks.deployment.mockResolvedValue({ id: "deployment" });
});

it.each([
    ["neither", {}, { entrypoint: null, startCommand: null }],
    ["a command", { arguments: ["node", "server.js"] }, { entrypoint: null, startCommand: "node server.js" }],
    // An empty start command, as a saved App migrated from one: it runs none of the image's command either way.
    ["an entrypoint", { entrypoint: ["tini", "--"], arguments: [] }, { entrypoint: "tini --", startCommand: "" }],
    [
        "words in U+00A0 and U+FEFF",
        { arguments: ["a\u00a0b", "\ufeff"] },
        { entrypoint: null, startCommand: '"a\u00a0b" "\ufeff"' },
    ],
    [
        "both",
        { entrypoint: ["/entry"], arguments: ["serve", "a b"] },
        { entrypoint: "/entry", startCommand: 'serve "a b"' },
    ],
    [
        "an empty entrypoint",
        { entrypoint: [], arguments: ["/app", "run"] },
        { entrypoint: "/app run", startCommand: "" },
    ],
    [
        "a database's command",
        { configuration: { appType: "POSTGRES" as const }, arguments: ["-c", "max_connections=200"] },
        { entrypoint: null, startCommand: "-c max_connections=200" },
    ],
    [
        "a database's entrypoint and command",
        {
            configuration: { appType: "REDIS" as const },
            entrypoint: ["redis-server"],
            arguments: ["--appendonly", "yes"],
        },
        { entrypoint: "redis-server", startCommand: "--appendonly yes" },
    ],
])(
    "gives a Compose service with %s its entrypoint and start command, as Compose runs them",
    async (_case, given, saved) => {
        await materialize({
            name: "Stack",
            namedVolumes: ["shared"],
            services: [service("web"), service("api", given)],
        });
        expect(mocks.saveApp).toHaveBeenNthCalledWith(2, expect.objectContaining(saved), false, transaction, {
            source: "stack",
        });
    },
);

it("preserves source variants, existing identity, shared volume ownership, and transaction scope", async () => {
    await materialize({
        name: "Stack",
        namedVolumes: ["shared"],
        services: [
            service("web"),
            service("worker", {
                build: { context: ".", dockerfile: "worker/Dockerfile" },
                arguments: ["node", "worker.js"],
                environment: { TOKEN: "secret", KEY: "-----BEGIN-----\nline\n-----END-----" },
            }),
        ],
    });
    expect(mocks.lockApps).toHaveBeenCalledWith(["app-web"], expect.any(Function), transaction);
    expect(mocks.lockApps.mock.invocationCallOrder[0]).toBeLessThan(mocks.saveApp.mock.invocationCallOrder[0]);
    expect(mocks.saveApp).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
            id: "app-web",
            name: "Custom web name",
            sourceType: "CONTAINER",
            buildMethod: "AUTOMATIC",
            gitUrl: null,
            githubRepositoryId: null,
            dockerfilePath: "./Dockerfile",
        }),
        false,
        transaction,
        { source: "stack" },
    );
    expect(mocks.saveApp).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
            name: "worker",
            sourceType: "GITHUB",
            buildMethod: "DOCKERFILE",
            gitUrl: "https://github.com/acme/source.git",
            githubRepositoryId: "repo",
            dockerfilePath: "worker/Dockerfile",
            entrypoint: null,
            startCommand: "node worker.js",
            variables: { TOKEN: "secret", KEY: "-----BEGIN-----\nline\n-----END-----" },
        }),
        false,
        transaction,
        { source: "stack" },
    );
    expect(mocks.createVolume).toHaveBeenNthCalledWith(1, {
        data: expect.objectContaining({ sharedVolumeId: null, sharedAccess: true }),
    });
    expect(mocks.createVolume).toHaveBeenNthCalledWith(2, {
        data: expect.objectContaining({ sharedVolumeId: "volume-app-web", shareWithOtherApps: true }),
    });
    expect(mocks.saveApp.mock.calls[0][0]).not.toHaveProperty("containerRegistryConnectionId");
    expect(mocks.createMember).toHaveBeenCalledWith({ data: expect.objectContaining({ managedFields: "[]" }) });
});

it("rejects removed members before changing any App", async () => {
    await expect(materialize({ name: "Stack", namedVolumes: [], services: [service("worker")] })).rejects.toThrow(
        "Delete those Apps first, then deploy.",
    );
    expect(mocks.saveApp).not.toHaveBeenCalled();
});

it("rejects hostname collisions before changing any App", async () => {
    mocks.members
        .mockReset()
        .mockResolvedValueOnce([existing])
        .mockResolvedValueOnce([{ serviceName: "web" }]);
    await expect(materialize({ name: "Stack", namedVolumes: [], services: [service("web")] })).rejects.toThrow(
        "is already used as a Private address in this Environment.",
    );
    expect(mocks.saveApp).not.toHaveBeenCalled();
});

describe("public URLs on import", () => {
    it("gives the chosen services a public URL named after the Stack, and skips an empty choice", async () => {
        mocks.stackMembers.mockResolvedValue([
            { appId: "app-web", serviceName: "web" },
            { appId: "app-worker", serviceName: "worker" },
        ]);
        mocks.assignHostname.mockResolvedValue({ id: "route-1" });
        await expect(
            stackService.publishServices("org-1", "stack-1", "shop", [{ name: "web" }, { name: "worker", port: 3000 }]),
        ).resolves.toEqual([]);
        expect(mocks.stackMembers).toHaveBeenCalledWith({
            where: { stackId: "stack-1", serviceName: { in: ["web", "worker"] }, stack: { organizationId: "org-1" } },
            select: { appId: true, serviceName: true },
        });
        expect(mocks.assignHostname).toHaveBeenCalledWith("org-1", "app-web", "shop", undefined);
        expect(mocks.assignHostname).toHaveBeenCalledWith("org-1", "app-worker", "shop", 3000);

        vi.clearAllMocks();
        await expect(stackService.publishServices("org-1", "stack-1", "shop", [])).resolves.toEqual([]);
        expect(mocks.stackMembers).not.toHaveBeenCalled();
    });

    it("returns each service that could not get a public URL, with the reason", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.stackMembers.mockResolvedValue([
            { appId: "app-a", serviceName: "a" },
            { appId: "app-b", serviceName: "b" },
            { appId: "app-c", serviceName: "c" },
        ]);
        mocks.assignHostname
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new ServiceException("Hostname taken."))
            .mockRejectedValueOnce(new Error("database down"));
        await expect(
            stackService.publishServices("org-1", "stack-1", "shop", [{ name: "a" }, { name: "b" }, { name: "c" }]),
        ).resolves.toEqual([
            { serviceName: "a", reason: "it has no port to route to" },
            { serviceName: "b", reason: "Hostname taken." },
            { serviceName: "c", reason: "the domain could not be saved" },
        ]);
        expect(error).toHaveBeenCalledOnce();
        error.mockRestore();
    });
});
