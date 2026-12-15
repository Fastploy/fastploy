import { migrationStatements } from "@/__tests__/migration-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { commandWords } from "@/shared/utils/command-words.utils";

/** The App's command as an entrypoint list, a typed command and arguments, which the migration joins into one line. */
describe("the start command migration", () => {
    const ctx = createPrismaTestContext("start-command-migration");
    const db = () => ctx.getDataAccess().client;

    it("joins each App's entrypoint or typed command and its arguments into the words they ran as", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("start");
        const { project, environment } = await createTestProjectAndEnvironment("start", organization.id, compute.id);
        await db().$executeRawUnsafe(
            `ALTER TABLE "App" DROP COLUMN "startCommand", ADD COLUMN "containerCommand" TEXT, ADD COLUMN "containerEntrypointJson" TEXT, ADD COLUMN "containerArgs" TEXT`,
        );
        const rows: [name: string, command: string | null, entrypoint: string | null, args: string | null][] = [
            ["typed", "node server.js", null, null],
            ["redis", "redis-server", null, '["--requirepass","$(REDIS_PASSWORD)","--appendonly","yes"]'],
            ["list", null, '["sh","-c","yarn migrate && yarn start"]', '["--port","3000"]'],
            ["quoted", null, '["printf","%s\\\\n","say \\"hi\\""]', null],
            ["cleared", null, "[]", '["/app","run"]'],
            ["args", null, null, '["-c","hba_file=/etc/fastploy/pg_hba.conf"]'],
            ["blank", "  ", null, null],
            ["none", null, null, null],
        ];
        for (const [name, command, entrypoint, args] of rows)
            await db().$executeRawUnsafe(
                `INSERT INTO "App" ("id", "name", "projectId", "environmentId", "containerCommand", "containerEntrypointJson", "containerArgs", "updatedAt") VALUES ($1, $1, $2, $3, $4, $5, $6, now())`,
                name,
                project.id,
                environment.id,
                command,
                entrypoint,
                args,
            );
        const stack = await db().stack.create({
            data: {
                name: "shop",
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
            },
        });
        await db().$executeRawUnsafe(
            `INSERT INTO "StackMember" ("id", "stackId", "serviceName", "appId", "managedFields", "overriddenFields", "updatedAt") VALUES ('member', $1, 'web', 'typed', $2, $3, now())`,
            stack.id,
            JSON.stringify(["containerCommand", "containerEntrypointJson", "containerArgs", "replicas"]),
            JSON.stringify(["containerArgs"]),
        );

        for (const statement of await migrationStatements("20270124090000_app_start_command"))
            await db().$executeRawUnsafe(statement);

        const apps = await db().$queryRawUnsafe<{ name: string; startCommand: string | null }[]>(
            `SELECT "name", "startCommand" FROM "App" ORDER BY "name"`,
        );
        const commands = Object.fromEntries(apps.map(({ name, startCommand }) => [name, startCommand]));
        expect(commands).toEqual({
            typed: "node server.js",
            redis: "redis-server --requirepass $(REDIS_PASSWORD) --appendonly yes",
            list: 'sh -c "yarn migrate && yarn start" --port 3000',
            quoted: 'printf "%s\\\\n" "say \\"hi\\""',
            cleared: "/app run",
            args: "-c hba_file=/etc/fastploy/pg_hba.conf",
            blank: null,
            none: null,
        });
        expect(commandWords(commands.quoted ?? "")).toEqual(["printf", "%s\\n", 'say "hi"']);
        expect(commandWords(commands.list ?? "")).toEqual(["sh", "-c", "yarn migrate && yarn start", "--port", "3000"]);
        expect(await db().stackMember.findUniqueOrThrow({ where: { id: "member" } })).toMatchObject({
            managedFields: JSON.stringify(["startCommand", "replicas"]),
            overriddenFields: JSON.stringify(["startCommand"]),
        });
    });
});
