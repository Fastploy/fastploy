const mocks = vi.hoisted(() => ({ replicas: vi.fn(), run: vi.fn(), decode: vi.fn(), dlog: vi.fn() }));

vi.mock("../runtime/runtime-client", () => ({
    default: { liveReplicas: mocks.replicas, runInContainer: mocks.run },
}));
vi.mock("../deployments/app-deployment.service", () => ({ decodeAppDeploymentSnapshot: mocks.decode }));
vi.mock("../deployments/deployment-logs.service", () => ({ dlog: mocks.dlog }));

import { createTestApp } from "@/__tests__/app-test.utils";
import dataAccess from "@/server/adapters/db.client";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import databasePasswordService from "./database-password.service";

const exited = { code: 0, signal: null, oomKilled: false, error: null };
const answer = (stdout = "") => ({ stdout, stderr: "", exit: exited, failed: false });

const VARIABLES: Record<string, Record<string, string>> = {
    POSTGRES: { POSTGRES_DB: "app", POSTGRES_USER: "owner", POSTGRES_PASSWORD: "old" },
    MYSQL: { MYSQL_DATABASE: "app", MYSQL_USER: "mysqluser", MYSQL_PASSWORD: "old", MYSQL_ROOT_PASSWORD: "old-root" },
    MARIADB: {
        MYSQL_DATABASE: "app",
        MYSQL_USER: "mariadbuser",
        MYSQL_PASSWORD: "old",
        MYSQL_ROOT_PASSWORD: "old-root",
    },
    MONGODB: {
        MONGO_INITDB_DATABASE: "app",
        MONGO_INITDB_ROOT_USERNAME: "mongouser",
        MONGO_INITDB_ROOT_PASSWORD: "old",
    },
    CLICKHOUSE: { CLICKHOUSE_USER: "clickhouseuser", CLICKHOUSE_PASSWORD: "old" },
};
const PORTS: Record<string, number> = { POSTGRES: 5432, MYSQL: 3306, MARIADB: 3306, MONGODB: 27017, CLICKHOUSE: 8123 };

const database = (appType: string, variables: Record<string, string> = {}) =>
    createTestApp({
        name: "db",
        appType,
        appPorts: [{ port: PORTS[appType] ?? 6379, protocol: "TCP" }],
        variables: { ...VARIABLES[appType], ...variables },
    } as never);

const running = (before: AppExecutionModel) => {
    mocks.decode.mockReturnValue(before);
    vi.spyOn(dataAccess.client.appDeployment, "findFirst").mockResolvedValue({ encryptedApp: "sealed" } as never);
    return before;
};

/** What each command run in the database said, its last argument. */
const statements = () => mocks.run.mock.calls.map((call) => (call[1] as string[]).at(-1));

describe("DatabasePasswordService.follow", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.replicas.mockResolvedValue([
            { replicaId: "r-1", appId: "demo-app", environmentId: "e", serverId: "s", ready: true },
        ]);
        mocks.run.mockResolvedValue(answer());
    });

    it("sets a changed password on the running PostgreSQL, with the running one's user", async () => {
        running(database("POSTGRES"));
        await databasePasswordService.follow("deployment-2", database("POSTGRES", { POSTGRES_PASSWORD: "it's new" }));

        expect(dataAccess.client.appDeployment.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ id: { not: "deployment-2" }, status: "APPLIED" }),
            }),
        );
        expect(statements()).toEqual([`ALTER ROLE "owner" WITH PASSWORD 'it''s new'`]);
        expect(mocks.dlog).toHaveBeenCalledWith("deployment-2", "Set owner's new password in PostgreSQL.");
    });

    it("sets MySQL's changed user and root passwords on each of their hosts, signed in as root", async () => {
        running(database("MYSQL"));
        mocks.run.mockResolvedValueOnce(answer("mysqluser\t%\nroot\t%\nroot\tlocalhost\n"));
        await databasePasswordService.follow(
            "deployment-2",
            database("MYSQL", { MYSQL_PASSWORD: String.raw`it's \ new`, MYSQL_ROOT_PASSWORD: "new-root" }),
        );

        expect(statements()).toEqual([
            "SELECT User, Host FROM mysql.user WHERE User IN ('mysqluser', 'root')",
            String.raw`ALTER USER 'mysqluser'@'%' IDENTIFIED BY 'it\'s \\ new', 'root'@'%' IDENTIFIED BY 'new-root', 'root'@'localhost' IDENTIFIED BY 'new-root'`,
        ]);
        const [, command] = mocks.run.mock.calls[0];
        expect(command.slice(0, 2)).toEqual(["sh", "-c"]);
        expect(command).toContain("mysql");
        expect(command[2]).toContain("-uroot");
        expect(mocks.dlog).toHaveBeenCalledWith("deployment-2", "Set mysqluser's and root's new passwords in MySQL.");
    });

    it("sets MariaDB's changed password for each of the user's hosts, keeping its other ways to sign in", async () => {
        running(database("MARIADB"));
        mocks.run.mockResolvedValueOnce(answer("mariadbuser\t%\nmariadbuser\tlocalhost\n"));
        await databasePasswordService.follow("deployment-2", database("MARIADB", { MYSQL_PASSWORD: "it's new" }));

        expect(statements()).toEqual([
            "SELECT User, Host FROM mysql.user WHERE User IN ('mariadbuser')",
            String.raw`SET PASSWORD FOR 'mariadbuser'@'%' = PASSWORD('it\'s new'); SET PASSWORD FOR 'mariadbuser'@'localhost' = PASSWORD('it\'s new')`,
        ]);
        expect(mocks.run.mock.calls[0][1]).toContain("mariadb");
        expect(mocks.dlog).toHaveBeenCalledWith("deployment-2", "Set mariadbuser's new password in MariaDB.");
    });

    it("sets MongoDB's changed root user password in the admin database", async () => {
        running(database("MONGODB"));
        await databasePasswordService.follow(
            "deployment-2",
            database("MONGODB", { MONGO_INITDB_ROOT_PASSWORD: String.raw`it's "new" \ ` }),
        );

        expect(statements()).toEqual([
            String.raw`db.getSiblingDB("admin").changeUserPassword("mongouser", "it's \"new\" \\ ")`,
        ]);
        expect(mocks.run.mock.calls[0][1][2]).toContain("--authenticationDatabase admin");
        expect(mocks.dlog).toHaveBeenCalledWith("deployment-2", "Set mongouser's new password in MongoDB.");
    });

    it("leaves Redis and ClickHouse alone, which take their password at every start", async () => {
        running(database("CLICKHOUSE"));
        await databasePasswordService.follow("deployment-2", database("CLICKHOUSE", { CLICKHOUSE_PASSWORD: "new" }));
        running(createTestApp({ appType: "REDIS", variables: { REDIS_PASSWORD: "old" } } as never));
        await databasePasswordService.follow(
            "deployment-2",
            createTestApp({ appType: "REDIS", variables: { REDIS_PASSWORD: "new" } } as never),
        );

        expect(mocks.run).not.toHaveBeenCalled();
    });

    it("leaves the database alone when no password changed, on a first deploy, and for other Apps", async () => {
        running(database("MYSQL"));
        await databasePasswordService.follow("deployment-2", database("MYSQL", { MYSQL_DATABASE: "other" }));

        vi.spyOn(dataAccess.client.appDeployment, "findFirst").mockResolvedValue(null);
        await databasePasswordService.follow("deployment-1", database("MONGODB", { MONGO_INITDB_ROOT_PASSWORD: "x" }));

        await databasePasswordService.follow("deployment-3", createTestApp({ appType: "APP" } as never));

        expect(mocks.run).not.toHaveBeenCalled();
    });

    it("fails the Deployment before its rollout when the database cannot take the password", async () => {
        running(database("MARIADB"));
        mocks.replicas.mockResolvedValueOnce([]);
        await expect(
            databasePasswordService.follow("deployment-2", database("MARIADB", { MYSQL_PASSWORD: "new" })),
        ).rejects.toThrow(
            "db's password changed, and MariaDB has to be running and answering to take it. Check that db runs, then deploy again.",
        );
    });

    it("says MySQL refused the password when it has no such user", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        running(database("MYSQL"));
        await expect(
            databasePasswordService.follow("deployment-2", database("MYSQL", { MYSQL_PASSWORD: "new" })),
        ).rejects.toThrow("MySQL refused db's new password. Check the database's logs, then deploy again.");
        expect(statements()).toHaveLength(1);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("No user named 'mysqluser' signs in."));
    });

    it("says the database refused the password and keeps the passwords out of the log", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        running(database("MONGODB"));
        mocks.run.mockResolvedValueOnce({
            stdout: "",
            stderr: "MongoServerError: Authentication failed for old with s3cret-new",
            exit: { ...exited, code: 1 },
            failed: true,
        });

        await expect(
            databasePasswordService.follow(
                "deployment-2",
                database("MONGODB", { MONGO_INITDB_ROOT_PASSWORD: "s3cret-new" }),
            ),
        ).rejects.toThrow("MongoDB refused db's new password. Check the database's logs, then deploy again.");
        const logged = error.mock.calls.flat().map(String).join(" ");
        expect(logged).toContain("Authentication failed");
        expect(logged).not.toContain("s3cret-new");
    });

    it("refuses a user changed with the password, which the database made only when it started empty", async () => {
        running(database("MONGODB"));
        await expect(
            databasePasswordService.follow(
                "deployment-2",
                database("MONGODB", { MONGO_INITDB_ROOT_USERNAME: "other", MONGO_INITDB_ROOT_PASSWORD: "new" }),
            ),
        ).rejects.toThrow(
            "db's user and password both changed. MongoDB makes its user only when it starts empty: change the password alone, deploy, then rename the user in the database.",
        );
        expect(mocks.run).not.toHaveBeenCalled();
    });
});
