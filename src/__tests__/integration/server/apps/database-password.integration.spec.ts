const mocks = vi.hoisted(() => ({
    containers: new Map<string, import("testcontainers").StartedTestContainer>(),
    /** Each database's running Deployment, by its App's ID. */
    running: new Map<string, import("@/shared/model/app-extended.model").AppExecutionModel>(),
}));

/** A Replica's commands run in the database's container, as the Agent runs them in the Replica's. */
vi.mock("@/server/runtime/runtime-client", () => ({
    default: {
        liveReplicas: async (appId: string) => [
            { replicaId: appId, appId, environmentId: "e", serverId: "s", phase: "RUNNING", ready: true },
        ],
        runInContainer: async ({ appId }: { appId: string }, command: string[]) => {
            const container = mocks.containers.get(appId);
            if (!container) throw new Error(`No container runs ${appId}.`);
            const { stdout, stderr, exitCode } = await container.exec(command);
            const exit = { code: exitCode, signal: null, oomKilled: false, error: null };
            return { stdout, stderr, exit, failed: exitCode !== 0 };
        },
    },
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            appDeployment: {
                findFirst: async ({ where }: { where: { appId: string } }) => ({ encryptedApp: where.appId }),
            },
        },
    },
}));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    decodeAppDeploymentSnapshot: (appId: string) => mocks.running.get(appId),
}));
vi.mock("@/server/deployments/deployment-logs.service", () => ({ dlog: vi.fn() }));

import { GenericContainer, type StartedTestContainer, Wait, type WaitStrategy } from "testcontainers";
import { createTestApp } from "@/__tests__/app-test.utils";
import { stopTestContainer, testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import databasePasswordService from "@/server/apps/database-password.service";
import type { AppTemplateModel } from "@/shared/model/app-template.model";
import { mariadbAppTemplate } from "@/shared/templates/databases/mariadb.template";
import { mongodbAppTemplate } from "@/shared/templates/databases/mongodb.template";
import { mysqlAppTemplate } from "@/shared/templates/databases/mysql.template";

/** Quotes, backslashes, a dollar sign and a space: each a client or a statement could take as its own. */
const NEW_PASSWORD = String.raw`it's "new" \ $HOME`;
const NEW_ROOT_PASSWORD = String.raw`root's \'new\'`;

const imageOf = (template: AppTemplateModel) =>
    String(template.templates[0].inputSettings.find(({ key }) => key === "containerImageSource")?.value);

type Engine = {
    appType: string;
    template: AppTemplateModel;
    port: number;
    variables: Record<string, string>;
    changed: Record<string, string>;
    wait: WaitStrategy;
    /** A command that exits 0 only when the user signs in with the password. */
    signIn: (user: string, password: string) => string[];
    /** The users and passwords that sign in once the change is set. */
    accounts: [string, string, string][];
};

const sql = (client: string) => (user: string, password: string) => [
    client,
    "-h",
    "127.0.0.1",
    `-u${user}`,
    `-p${password}`,
    "-e",
    "SELECT 1",
];

const ENGINES: Engine[] = [
    {
        appType: "MYSQL",
        template: mysqlAppTemplate,
        port: 3306,
        variables: {
            MYSQL_DATABASE: "shop",
            MYSQL_USER: "shop",
            MYSQL_PASSWORD: "old",
            MYSQL_ROOT_PASSWORD: "old-root",
        },
        changed: { MYSQL_PASSWORD: NEW_PASSWORD, MYSQL_ROOT_PASSWORD: NEW_ROOT_PASSWORD },
        wait: Wait.forSuccessfulCommand("mysqladmin ping -h 127.0.0.1 --silent"),
        signIn: sql("mysql"),
        accounts: [
            ["shop", "old", NEW_PASSWORD],
            ["root", "old-root", NEW_ROOT_PASSWORD],
        ],
    },
    {
        appType: "MARIADB",
        template: mariadbAppTemplate,
        port: 3306,
        variables: {
            MYSQL_DATABASE: "shop",
            MYSQL_USER: "shop",
            MYSQL_PASSWORD: "old",
            MYSQL_ROOT_PASSWORD: "old-root",
        },
        changed: { MYSQL_PASSWORD: NEW_PASSWORD, MYSQL_ROOT_PASSWORD: NEW_ROOT_PASSWORD },
        wait: Wait.forSuccessfulCommand("healthcheck.sh --connect --innodb_initialized"),
        signIn: sql("mariadb"),
        accounts: [
            ["shop", "old", NEW_PASSWORD],
            ["root", "old-root", NEW_ROOT_PASSWORD],
        ],
    },
    {
        appType: "MONGODB",
        template: mongodbAppTemplate,
        port: 27017,
        variables: {
            MONGO_INITDB_DATABASE: "shop",
            MONGO_INITDB_ROOT_USERNAME: "shop",
            MONGO_INITDB_ROOT_PASSWORD: "old",
        },
        changed: { MONGO_INITDB_ROOT_PASSWORD: NEW_PASSWORD },
        // Its image starts it once without authentication to make the user, then again for good.
        wait: Wait.forLogMessage(/Waiting for connections/, 2),
        signIn: (user, password) => [
            "mongosh",
            "--quiet",
            "--norc",
            "--host",
            "127.0.0.1",
            `--username=${user}`,
            `--password=${password}`,
            "--authenticationDatabase",
            "admin",
            "--eval",
            "quit(db.adminCommand({ listDatabases: 1 }).ok ? 0 : 1)",
        ],
        accounts: [["shop", "old", NEW_PASSWORD]],
    },
];

/**
 * Each database as its template runs it, with a data directory made from the first variables; a Deployment with
 * changed passwords sets them in the running database, whose image reads its variables only when it starts empty.
 */
describe.concurrent("a database's changed password on deploy", () => {
    afterAll(async () => {
        await Promise.all([...mocks.containers.values()].map((container) => stopTestContainer(container)));
    });

    beforeAll(async () => {
        await Promise.all(
            ENGINES.map(async ({ appType, template, port, variables, wait }) => {
                const container = await new GenericContainer(imageOf(template))
                    .withEnvironment(variables)
                    .withExposedPorts(port)
                    .withWaitStrategy(wait)
                    .withStartupTimeout(240_000)
                    .withLabels(testContainerOwnerLabels())
                    .start();
                mocks.containers.set(appType, container);
            }),
        );
    }, 300_000);

    it.each(ENGINES)(
        "sets $appType's new passwords, so they sign in and the old ones no longer do",
        async ({ appType, port, variables, changed, signIn, accounts }) => {
            const app = (values: Record<string, string>) =>
                createTestApp({
                    id: appType,
                    name: "db",
                    appType,
                    appPorts: [{ port, protocol: "TCP" }],
                    variables: values,
                } as never);
            const container = mocks.containers.get(appType) as StartedTestContainer;
            const signsIn = async (user: string, password: string) =>
                (await container.exec(signIn(user, password))).exitCode === 0;
            mocks.running.set(appType, app(variables));

            await databasePasswordService.follow(`deployment-${appType}`, app({ ...variables, ...changed }));

            for (const [user, was, now] of accounts) {
                expect(await signsIn(user, now), `${user} signs in with the new password`).toBe(true);
                expect(await signsIn(user, was), `${user} no longer signs in with the old one`).toBe(false);
            }
        },
        60_000,
    );
});
