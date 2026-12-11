/// <reference types="vite/types/importMeta.d.ts" />

// The integration project has no Servers: no Deployment or run older than its row exists there.
vi.mock("@/server/deployments/deployment.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return { default: Object.assign(original.default, { getDeploymentHistoryEntryById: async () => undefined }) };
});
vi.mock("@/server/jobs/app-job.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return { default: Object.assign(original.default, { getRun: async () => undefined }) };
});

import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import type { BoundRoute } from "@/api/bind";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import { type Contract, surfacePrefix } from "@/shared/api/contract";
import { appContracts } from "@/shared/contracts/app";
import { rawContracts } from "@/shared/contracts/raw";
import { v1Contracts } from "@/shared/contracts/v1";
import { type Decide, expected, type Outcome, PERSONAS, type Persona, type Who } from "./matrix/expectations";
import type { Fixture, OrganizationIds } from "./matrix/matrix.utils";
import { rawFixtures } from "./matrix/raw.fixtures";
import { PASSWORD, seedGroups, seedLimitedKeys, seedOrganization, seedOtherApp } from "./matrix/seed";
import { v1Fixtures } from "./matrix/v1.fixtures";

const base = "https://fastploy.example.com";

type Credentials = { key: string; cookie: string };
type Fixtures = (ids: OrganizationIds) => Record<string, Fixture>;

/**
 * Each `/api/app` area's fixtures, found by name, so an area's pull request adds its own file and edits no list here:
 * every function a `matrix/<area>.fixtures.ts` exports gives fixtures, and its `inHandler`, if any, says how the
 * area's contracts that authorize in their handlers decide.
 */
type AreaModule = { inHandler?: Record<string, Decide> } & Record<string, unknown>;
const AREAS = import.meta.glob<AreaModule>(
    ["./matrix/*.fixtures.ts", "!./matrix/v1.fixtures.ts", "!./matrix/raw.fixtures.ts"],
    { eager: true },
);

/** Every area's fixtures, failing on a contract two areas both give one. */
function appFixtures(ids: OrganizationIds) {
    const fixtures: Record<string, Fixture> = {};
    for (const [file, area] of Object.entries(AREAS)) {
        const given = Object.values(area).filter((give): give is Fixtures => typeof give === "function");
        for (const [contract, fixture] of given.flatMap((give) => Object.entries(give(ids)))) {
            if (contract in fixtures) throw new Error(`${file} gives ${contract} a second fixture.`);
            fixtures[contract] = fixture;
        }
    }
    return fixtures;
}
const appInHandler: Record<string, Decide> = Object.assign({}, ...Object.values(AREAS).map((area) => area.inHandler));

function urlOf(contract: Contract, { params = {}, query = {} }: Fixture) {
    const path = contract.path.replace(/:(\w+)/g, (_segment, name: string) => encodeURIComponent(params[name] ?? ""));
    const search = new URLSearchParams(query).toString();
    return `${base}${surfacePrefix[contract.surface]}${path}${search ? `?${search}` : ""}`;
}

/** Each request from its own address, so the limits of domains anyone may call count none of the others. */
let nextAddress = 0;

function requestOf(contract: Contract, fixture: Fixture, headers: Record<string, string>) {
    const post = contract.method === "POST";
    nextAddress += 1;
    const address = `10.${(nextAddress >> 16) & 255}.${(nextAddress >> 8) & 255}.${nextAddress & 255}`;
    return new Request(urlOf(contract, fixture), {
        method: contract.method,
        headers: { ...headers, "x-real-ip": address, ...(post ? { "content-type": "application/json" } : {}) },
        body: post ? JSON.stringify(fixture.body ?? {}) : undefined,
    });
}

/**
 * Each persona sends what it has: its key to v1, its session (from the dashboard's origin) to the dashboard's API,
 * and a key-only one its key.
 */
function credentialsFor(contract: Contract, persona: Persona, { key, cookie }: Credentials): Record<string, string> {
    if (contract.surface === "v1" || persona.keyOnly) return { authorization: `Bearer ${key}` };
    // The dashboard's own pages send their origin, which every session change must carry.
    return { cookie, origin: base };
}

describe("the authorization matrix", () => {
    const ctx = createPrismaTestContext("authorization-matrix");
    let auth: typeof import("@/server/auth/better-auth").auth;
    let createPipeline: typeof import("@/api/pipeline").createPipeline;
    let bind: typeof import("@/api/bind").bind;
    let real: Record<keyof typeof surfacePrefix, (request: Request) => Promise<Response>>;
    let nextIp = 1;

    // Better Auth binds the Prisma client on import, so it, and the pipeline reading sessions, load afterwards.
    beforeAll(async () => {
        vi.stubEnv("PUBLIC_URL", base);
        vi.stubEnv("BETTER_AUTH_SECRET", "a-long-isolated-better-auth-testing-secret-123456");
        // Have I Been Pwned knows none of these passwords, and nothing else is reached.
        vi.stubGlobal("fetch", async () => new Response("0000000000000000000000000000000000A:0"));
        ({ auth } = await import("@/server/auth/better-auth"));
        ({ createPipeline } = await import("@/api/pipeline"));
        ({ bind } = await import("@/api/bind"));
        real = {
            v1: (await import("@/api/v1/api-index")).handleApiV1Request,
            app: (await import("@/api/app")).handleAppApiRequest,
            raw: (await import("@/api/raw")).handleRawRequest,
        };
    });
    afterAll(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    const db = () => ctx.getDataAccess().client;

    async function signIn(email: string, userId: string, organizationId: string) {
        const response = await auth.handler(
            new Request(`${base}/api/auth/sign-in/email`, {
                method: "POST",
                headers: { "content-type": "application/json", origin: base, "x-real-ip": `198.51.100.${nextIp++}` },
                body: JSON.stringify({ email, password: PASSWORD }),
            }),
        );
        await db().session.updateMany({ where: { userId }, data: { activeOrganizationId: organizationId } });
        return response.headers.get("set-cookie")?.split(";")[0] ?? "";
    }

    async function join(userId: string, organizationId: string, role: string, userGroupId: string | null) {
        await db().member.create({
            data: { id: crypto.randomUUID(), createdAt: new Date(), organizationId, userId, role, userGroupId },
        });
    }

    /** A person of Organization A with their role, group and platform standing, signed in and with a key. */
    async function seedPerson(who: Who, persona: Persona, ids: OrganizationIds, groupOf: (who: Who) => string | null) {
        const { user, organization } = await userService.registerUser(`${who.toLowerCase()}@example.com`, PASSWORD, {
            emailVerified: true,
        });
        const role = who === "admin" ? "admin" : "member";
        if (!persona.outside) await join(user.id, ids.organizationId, role, groupOf(who));
        const cookie = await signIn(user.email, user.id, persona.outside ? organization.id : ids.organizationId);
        // An operator who belongs to no ACTIVE Organization.
        if (persona.outside)
            await db().organization.update({ where: { id: organization.id }, data: { platformStatus: "SUSPENDED" } });
        if (persona.platformRole)
            await db().user.update({
                where: { id: user.id },
                data: {
                    role: persona.platformRole,
                    banned: !!persona.banned,
                    twoFactorEnabled: persona.twoFactor !== false,
                },
            });
        return { key: await restApiKeyService.create(user.id, ids.organizationId, { name: who }), cookie };
    }

    async function seedPersonas(ids: OrganizationIds, owner: { id: string; email: string }) {
        const groups = await seedGroups(db(), ids);
        const groupOf = (who: Who) =>
            who in groups
                ? groups[who as keyof typeof groups]
                : who === "noGroup" || who === "admin"
                  ? null
                  : groups.member;
        const ownerCookie = await signIn(owner.email, owner.id, ids.organizationId);
        const keys = await seedLimitedKeys(owner.id, ids);
        const people = {} as Record<Who, Credentials>;
        for (const [who, persona] of Object.entries(PERSONAS) as [Who, Persona][]) {
            if (who === "owner")
                people[who] = {
                    key: await restApiKeyService.create(owner.id, ids.organizationId, { name: "owner" }),
                    cookie: ownerCookie,
                };
            else if (who in keys) people[who] = { key: keys[who as keyof typeof keys], cookie: "" };
            else people[who] = await seedPerson(who, persona, ids, groupOf);
        }
        return people;
    }

    const tracker = { reached: false };
    /** A pipeline whose handlers only say a request reached them: identity, resolvers and `authorize` decide. */
    const stubbed = (contracts: Contract[], surface: keyof typeof surfacePrefix) =>
        createPipeline({
            surface,
            routes: contracts.map(
                (contract): BoundRoute =>
                    bind(contract, async () => {
                        tracker.reached = true;
                        throw new Error("reached the handler");
                    }),
            ),
        });

    /**
     * How a request ended. A contract that authorizes in its handler runs the real handler, and passes unless it
     * answers 401, 403 or 404; any other runs a stub, and passes when the request reaches it.
     */
    async function outcomeOf(contract: Contract, request: Request, stub: (request: Request) => Promise<Response>) {
        if (contract.access.kind === "inHandler") {
            const { status } = await real[contract.surface](request);
            return ([401, 403, 404].includes(status) ? status : "pass") as Outcome;
        }
        tracker.reached = false;
        const { status } = await stub(request);
        return (tracker.reached ? "pass" : status) as Outcome;
    }

    const SURFACES: {
        surface: keyof typeof surfacePrefix;
        contracts: Record<string, Contract>;
        fixtures: Fixtures;
        inHandler?: Record<string, Decide>;
    }[] = [
        {
            surface: "v1",
            // Creating an App, beside the fixture's update of App A.
            contracts: { ...v1Contracts, "saveApp:create": v1Contracts.saveApp },
            fixtures: (ids) => {
                const fixtures = v1Fixtures(ids);
                const { id: _id, ...created } = fixtures.saveApp.body;
                return { ...fixtures, "saveApp:create": { body: { ...created, name: "worker" } } } as Record<
                    string,
                    Fixture
                >;
            },
        },
        { surface: "app", contracts: appContracts, fixtures: appFixtures, inHandler: appInHandler },
        { surface: "raw", contracts: rawContracts, fixtures: () => rawFixtures() as Record<string, Fixture> },
    ];

    it("answers every contract as its access and its handler say, for every persona", async () => {
        const { ids, owner } = await seedOrganization(db(), "a");
        const people = await seedPersonas(ids, owner);
        const silenced = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const actual: string[] = [];
        const wanted: string[] = [];
        for (const { surface, contracts, fixtures, inHandler } of SURFACES) {
            const stub = stubbed(Object.values(contracts), surface);
            const byContract = fixtures(ids);
            const unknown = Object.keys(byContract).filter((name) => !(name in contracts));
            expect(unknown, `fixtures for no ${surface} contract`).toEqual([]);
            for (const [name, contract] of Object.entries(contracts)) {
                expect(byContract[name], `${name} needs a fixture`).toBeDefined();
                for (const [who, persona] of Object.entries(PERSONAS) as [Who, Persona][]) {
                    const request = requestOf(
                        contract,
                        byContract[name] ?? {},
                        credentialsFor(contract, persona, people[who]),
                    );
                    actual.push(`${name} ${who} ${await outcomeOf(contract, request, stub)}`);
                    wanted.push(`${name} ${who} ${expected(persona, contract, name, inHandler)}`);
                }
            }
        }
        silenced.mockRestore();
        expect(actual).toEqual(wanted);
        // Some 1,300 requests after seeding twenty people, who each hash a password and sign in.
    }, 300_000);

    // Their levels are named here, as the matrix takes each from its contract.
    it.each([
        "restoreDatabaseBackup",
        "restoreVolumeBackup",
        "verifyBackup",
        "cancelVerification",
        "cancelBackupRun",
        "exportRecoveryPackage",
    ] as const)("asks for write access to the App for %s, and not only for seeing its Backups", async (name) => {
        const { ids } = await seedOrganization(db(), "a");
        const groups = await seedGroups(db(), ids);
        const contract = appContracts[name];
        const outcomes: Outcome[] = [];
        for (const who of ["backupsReader", "backupsGroup"] as const) {
            const { cookie } = await seedPerson(who, PERSONAS[who], ids, () => groups[who]);
            const request = requestOf(contract, appFixtures(ids)[name] ?? {}, { cookie, origin: base });
            outcomes.push(await outcomeOf(contract, request, stubbed([contract], "app")));
        }
        expect(outcomes).toEqual([403, "pass"]);
    });

    it("answers 404 for another App's Deployment, run or job named through App A, for its owner too", async () => {
        const { ids, owner } = await seedOrganization(db(), "a");
        const other = await seedOtherApp(db(), ids);
        const key = await restApiKeyService.create(owner.id, ids.organizationId, { name: "owner" });
        const app = { appId: ids.appId };
        const through: [keyof typeof v1Contracts, Fixture][] = [
            ["getDeployment", { params: { ...app, deploymentId: other.deploymentId } }],
            ["getDeploymentLogs", { params: { ...app, deploymentId: other.deploymentId } }],
            ["rollbackDeployment", { params: { ...app, deploymentId: other.deploymentId } }],
            ["cancelDeployment", { params: { ...app, deploymentId: other.deploymentId } }],
            ["getRun", { params: { ...app, runId: other.runId } }],
            ["getRunLogs", { params: { ...app, runId: other.runId } }],
            ["followRun", { params: { ...app, runId: other.runId } }],
            ["cancelRun", { params: { ...app, runId: other.runId } }],
            ["runCronJob", { params: { ...app, name: other.jobName } }],
        ];
        const statuses: string[] = [];
        for (const [name, fixture] of through) {
            const response = await real.v1(requestOf(v1Contracts[name], fixture, { authorization: `Bearer ${key}` }));
            statuses.push(`${name} ${response.status}`);
        }
        expect(statuses).toEqual(through.map(([name]) => `${name} 404`));
    });

    it("answers 404 to another Organization's owner and admin for every contract that names a resource", async () => {
        const a = await seedOrganization(db(), "a");
        const b = await seedOrganization(db(), "b");
        const { user: adminB } = await userService.registerUser("admin-b@example.com", PASSWORD, {
            emailVerified: true,
        });
        await join(adminB.id, b.ids.organizationId, "admin", null);
        const outsiders = {
            ownerB: {
                key: await restApiKeyService.create(b.owner.id, b.ids.organizationId, { name: "owner" }),
                cookie: await signIn(b.owner.email, b.owner.id, b.ids.organizationId),
            },
            adminB: {
                key: await restApiKeyService.create(adminB.id, b.ids.organizationId, { name: "admin" }),
                cookie: await signIn(adminB.email, adminB.id, b.ids.organizationId),
            },
        };
        const silenced = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const actual: string[] = [];
        const wanted: string[] = [];
        // Operator domains reach every Organization by design, so they are not tenant-scoped.
        for (const { contracts, fixtures } of SURFACES) {
            const byContract = fixtures(a.ids);
            const named = Object.entries(contracts).filter(
                ([, contract]) => contract.path.includes(":") && contract.access.kind !== "platform",
            );
            for (const [name, contract] of named)
                for (const [who, credentials] of Object.entries(outsiders)) {
                    const request = requestOf(
                        contract,
                        byContract[name] ?? {},
                        credentialsFor(contract, {} as Persona, credentials),
                    );
                    actual.push(`${name} ${who} ${(await real[contract.surface](request)).status}`);
                    wanted.push(`${name} ${who} 404`);
                }
        }
        silenced.mockRestore();
        expect(wanted.length).toBeGreaterThan(90);
        expect(actual).toEqual(wanted);
    }, 120_000);
});
