import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { decodeAppDeploymentSnapshot } from "../deployments/app-deployment.service";
import { dlog } from "../deployments/deployment-logs.service";
import { type DatabaseAccount, databaseAccounts } from "./app-template.utils";
import databaseExecService from "./database-exec.service";
import postgresExecService from "./postgres-exec.service";

const pgLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;
const pgIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;
/** MySQL and MariaDB read a backslash in a string as an escape. */
const sqlString = (value: string) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", String.raw`\'`)}'`;

/** As root, with the root password the running database's image set from the same variables. */
const SQL_CLIENT = [
    'password=$MARIADB_ROOT_PASSWORD; [ -n "$password" ] || password=$MYSQL_ROOT_PASSWORD',
    'client=$1; shift; [ -z "$password" ] || set -- "$@" "-p$password"',
    'exec "$client" -uroot --batch --raw --skip-column-names -e "$@"',
].join("\n");
const MONGOSH =
    'exec mongosh --quiet --norc --host 127.0.0.1 --username="$MONGO_INITDB_ROOT_USERNAME" --password="$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "$1"';

type SetPasswords = (app: AppExecutionModel, accounts: DatabaseAccount[]) => Promise<unknown>;
type SqlAccount = { account: string; password: string };

const sqlClient = (app: AppExecutionModel, client: string, statements: string) =>
    databaseExecService.run(app, ["sh", "-c", SQL_CLIENT, "sql", client, statements]);

/** Each account on every host its user was made for, such as root at `localhost` and at `%`. */
async function sqlAccounts(app: AppExecutionModel, client: string, accounts: DatabaseAccount[]) {
    const users = accounts.map(({ username }) => sqlString(username)).join(", ");
    const rows = await sqlClient(app, client, `SELECT User, Host FROM mysql.user WHERE User IN (${users})`);
    const found = rows
        .split("\n")
        .filter(Boolean)
        .map((row): SqlAccount => {
            const [user, host] = row.split("\t");
            const { password } = accounts.find(({ username }) => username === user) as DatabaseAccount;
            return { account: `${sqlString(user)}@${sqlString(host)}`, password };
        });
    if (found.length === 0) throw new Error(`No user named ${users} signs in.`);
    return found;
}

/** The databases whose images make their users only when their data directory is empty. */
const setPasswords: Partial<Record<string, SetPasswords>> = {
    POSTGRES: (app, accounts) =>
        postgresExecService.run(
            app,
            accounts
                .map(
                    ({ username, password }) =>
                        `ALTER ROLE ${pgIdentifier(username)} WITH PASSWORD ${pgLiteral(password)}`,
                )
                .join("; "),
        ),
    MYSQL: async (app, accounts) => {
        const found = await sqlAccounts(app, "mysql", accounts);
        const changes = found.map(({ account, password }) => `${account} IDENTIFIED BY ${sqlString(password)}`);
        await sqlClient(app, "mysql", `ALTER USER ${changes.join(", ")}`);
    },
    /** SET PASSWORD changes only the password, and keeps an account's other ways to sign in, such as root's socket. */
    MARIADB: async (app, accounts) => {
        const found = await sqlAccounts(app, "mariadb", accounts);
        const changes = found.map(
            ({ account, password }) => `SET PASSWORD FOR ${account} = PASSWORD(${sqlString(password)})`,
        );
        await sqlClient(app, "mariadb", changes.join("; "));
    },
    MONGODB: (app, accounts) => {
        const changes = accounts.map(
            ({ username, password }) =>
                `db.getSiblingDB("admin").changeUserPassword(${JSON.stringify(username)}, ${JSON.stringify(password)})`,
        );
        return databaseExecService.run(app, ["sh", "-c", MONGOSH, "mongosh", changes.join("; ")]);
    },
};

function changedAccounts(app: AppExecutionModel, before: AppExecutionModel, engine: string) {
    const was = databaseAccounts(before);
    return databaseAccounts(app).filter((account) => {
        const old = was.find(({ role }) => role === account.role);
        if (!old || old.password === account.password) return false;
        if (old.username !== account.username)
            throw new DeploymentFailedException(
                `${app.name}'s user and password both changed. ${engine} makes its user only when it starts empty: change the password alone, deploy, then rename the user in the database.`,
            );
        return true;
    });
}

function withoutPasswords(error: unknown, accounts: DatabaseAccount[]) {
    const text = error instanceof Error ? error.message : String(error);
    return accounts.reduce((hidden, { password }) => hidden.replaceAll(password, "[password]"), text);
}

/**
 * PostgreSQL, MySQL, MariaDB and MongoDB read their password variables only when they make their data directory, so a
 * changed one is set on the running database before the Deployment that carries it replaces it: the Apps that read the
 * database's reference variables connect with the new one once they are deployed, and the database never refuses its
 * own. Redis and ClickHouse take theirs from their arguments and variables at every start.
 */
class DatabasePasswordService {
    async follow(deploymentId: string, app: AppExecutionModel): Promise<void> {
        const set = setPasswords[app.appType];
        if (!set) return;
        const running = await dataAccess.client.appDeployment.findFirst({
            where: { appId: app.id, id: { not: deploymentId }, status: "APPLIED", encryptedApp: { not: null } },
            orderBy: { createdAt: "desc" },
            select: { encryptedApp: true },
        });
        if (!running) return;
        const before = decodeAppDeploymentSnapshot(running.encryptedApp);
        const engine = databaseEngineLabel(app.appType);
        const changed = changedAccounts(app, before, engine);
        if (changed.length === 0) return;
        await set(before, changed).catch((error: unknown) => {
            if (error instanceof ServiceException)
                throw new DeploymentFailedException(
                    `${app.name}'s password changed, and ${engine} has to be running and answering to take it. Check that ${app.name} runs, then deploy again.`,
                );
            const secrets = [...changed, ...databaseAccounts(before)];
            console.error(`${engine} App ${app.id} refused its new password: ${withoutPasswords(error, secrets)}`);
            throw new DeploymentFailedException(
                `${engine} refused ${app.name}'s new password. Check the database's logs, then deploy again.`,
            );
        });
        const names = changed.map(({ username }) => `${username}'s`).join(" and ");
        await dlog(deploymentId, `Set ${names} new password${changed.length > 1 ? "s" : ""} in ${engine}.`);
    }
}

const databasePasswordService = new DatabasePasswordService();
export default databasePasswordService;
