import { migrationStatements } from "@/__tests__/migration-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { snapshotCommands } from "@/server/deployments/snapshot-command.utils";
import { desiredServices } from "@/server/stacks/file/file-desired-state.utils";
import { type CurrentService, planService } from "@/server/stacks/file/file-plan.utils";
import type { FastployService } from "@/shared/model/fastploy-file.model";
import { commandWords } from "@/shared/utils/command-words.utils";

/** An App the plan compares a file with, the same in everything but its commands. */
const CURRENT = {
    appId: "app-web",
    name: "web",
    appType: "APP",
    ports: [],
    exposures: [],
    domains: [],
    generatedDomains: [],
    basicAuths: [],
    volumes: [],
    cronJobs: [],
    extensions: [],
    publicAccess: false,
    variables: {},
    fileImage: null,
    stack: { id: "stack-1", name: "shop" },
    registry: null,
    imageDigest: null,
};

type Row = [name: string, command: string | null, entrypoint: string | null, args: string | null];

/** Each combination of the fields an App kept its command in, with ones no deploy could run. */
const ROWS: Row[] = [
    ["none", null, null, null],
    ["typed", "node server.js", null, null],
    ["typed on lines", "  sh -c 'yarn migrate\nyarn start'\n", null, null],
    ["blank", " \t\n", null, null],
    ["args", null, null, '["-c","hba_file=/etc/fastploy/pg_hba.conf"]'],
    ["empty args", null, null, "[]"],
    ["redis", "redis-server", null, '["--requirepass","$(REDIS_PASSWORD)","--appendonly","yes"]'],
    ["list", null, '["sh","-c","yarn migrate && yarn start"]', '["--port","3000"]'],
    ["list alone", null, '["/entry","--flag"]', null],
    ["list and empty args", null, '["/entry"]', "[]"],
    ["all three", "ignored", '["/entry"]', '["serve"]'],
    ["quoted", null, '["printf","%s\\\\n","say \\"hi\\"",""]', null],
    ["cleared", null, "[]", '["/app","run"]'],
    ["cleared alone", null, "[]", null],
    ["entrypoint no JSON", "run", "[oops", null],
    ["entrypoint empty text", null, "", '["serve"]'],
    ["entrypoint a string", null, '"/entry"', null],
    ["args an object", null, null, '{"a":1}'],
    ["args with a number", "run", null, '["a",1]'],
    ["typed escaped space", "a\\ ", null, null],
    ["typed blank in U+00A0 and U+FEFF", "\u00a0\ufeff\u3000", null, null],
    ["args in U+00A0, U+202F, U+FEFF", null, null, JSON.stringify(["b\u00a0``", ",=\ufeff", "x\u202fy"])],
    ["entrypoint in U+2028", null, JSON.stringify(["a\u2028b", "\u3000"]), null],
];

/** Each form of fastploy.yaml's command keys, saved as applying a file saved it before the migration. */
const FILES: [name: string, service: Pick<FastployService, "command" | "args">][] = [
    ["file none", {}],
    ["file line", { command: 'sh -c "yarn migrate && yarn start"' }],
    ["file array", { command: ["node", "server.js"] }],
    ["file args", { args: ["--port", "8080"] }],
    ["file empty args", { args: [] }],
    ["file line and args", { command: "redis-server", args: ["--appendonly", "yes"] }],
    ["file array and args", { command: ["/entry"], args: ["serve", "a b"] }],
];

const fileRow = ([name, { command, args }]: (typeof FILES)[number]): Row =>
    command === undefined && args === undefined
        ? [name, null, null, null]
        : [
              name,
              typeof command === "string" ? command : null,
              Array.isArray(command) ? JSON.stringify(command) : null,
              args ? JSON.stringify(args) : null,
          ];

/** The commands the file sets, as its plan compares them with an App's. */
function fileCommands(service: Pick<FastployService, "command" | "args">) {
    const [desired] = desiredServices(
        { web: { image: "nginx:1", ...service } },
        { github: null, vaultLinked: false, registries: [] },
    );
    const { entrypoint = null, startCommand = null } = desired?.settings ?? {};
    return { ...desired, settings: { entrypoint, startCommand } } as NonNullable<typeof desired>;
}

describe("the start command migration", () => {
    const ctx = createPrismaTestContext("start-command-migration");
    const db = () => ctx.getDataAccess().client;

    const execute = (sql: string, ...values: (string | null)[]) => db().$executeRawUnsafe(sql, ...values);

    type Commands = { entrypoint: string | null; startCommand: string | null };

    /** Apps with the three commands of before the migration, and a Stack that manages one's, all migrated. */
    async function migrate(): Promise<Record<string, Commands>> {
        const { organization, compute } = await createTestOrganizationAndCompute("start");
        const { project, environment } = await createTestProjectAndEnvironment("start", organization.id, compute.id);
        // The functions the migration makes for its own session, of a test before.
        await execute("DISCARD TEMP");
        await execute(
            `ALTER TABLE "App" DROP COLUMN "entrypoint", DROP COLUMN "startCommand", ADD COLUMN "containerCommand" TEXT, ADD COLUMN "containerEntrypointJson" TEXT, ADD COLUMN "containerArgs" TEXT`,
        );
        for (const [name, command, entrypoint, args] of [...ROWS, ...FILES.map(fileRow)])
            await execute(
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
        await execute(
            `INSERT INTO "StackMember" ("id", "stackId", "serviceName", "appId", "managedFields", "overriddenFields", "updatedAt") VALUES ('member', $1, 'web', 'typed', $2, $3, now())`,
            stack.id,
            JSON.stringify(["containerCommand", "containerEntrypointJson", "containerArgs", "replicas"]),
            JSON.stringify(["containerArgs"]),
        );
        for (const statement of await migrationStatements("20270124090000_app_start_command")) await execute(statement);
        const apps = await db().$queryRawUnsafe<({ name: string } & Commands)[]>(
            `SELECT "name", "entrypoint", "startCommand" FROM "App"`,
        );
        return Object.fromEntries(apps.map(({ name, ...commands }) => [name, commands]));
    }

    it("gives each App the entrypoint and start command that run the words it ran, as a snapshot reads them", async () => {
        const migrated = await migrate();
        const words = (name: string, command: keyof Commands) => commandWords(migrated[name]?.[command] ?? "");
        for (const [name, containerCommand, containerEntrypointJson, containerArgs] of ROWS)
            expect({ name, ...migrated[name] }).toEqual({
                name,
                ...snapshotCommands({ containerCommand, containerEntrypointJson, containerArgs }),
            });
        expect(migrated).toMatchObject({
            typed: { entrypoint: "node server.js", startCommand: null },
            "empty args": { entrypoint: null, startCommand: "" },
            redis: { entrypoint: "redis-server", startCommand: "--requirepass $(REDIS_PASSWORD) --appendonly yes" },
            list: { entrypoint: 'sh -c "yarn migrate && yarn start"', startCommand: "--port 3000" },
            cleared: { entrypoint: "/app run", startCommand: "" },
            "cleared alone": { entrypoint: null, startCommand: null },
            "typed escaped space": { entrypoint: "a\\ ", startCommand: null },
            "typed blank in U+00A0 and U+FEFF": { entrypoint: null, startCommand: null },
        });
        expect(words("quoted", "entrypoint")).toEqual(["printf", "%s\\n", 'say "hi"', ""]);
        expect(words("args in U+00A0, U+202F, U+FEFF", "startCommand")).toEqual(["b\u00a0``", ",=\ufeff", "x\u202fy"]);
        expect(words("typed on lines", "entrypoint")).toEqual(["sh", "-c", "yarn migrate\nyarn start"]);
        expect(await db().stackMember.findUniqueOrThrow({ where: { id: "member" } })).toMatchObject({
            managedFields: JSON.stringify(["entrypoint", "startCommand", "replicas"]),
            overriddenFields: JSON.stringify(["startCommand"]),
        });
    });

    it("changes nothing when a file Stack is applied again, which sets what its Apps were migrated to", async () => {
        const migrated = await migrate();
        for (const [name, service] of FILES) {
            const desired = fileCommands(service);
            expect({ name, ...migrated[name] }).toEqual({ name, ...desired.settings });
            const current = { ...CURRENT, settings: migrated[name] } as unknown as CurrentService;
            expect(planService(desired, current, "stack-1")).toMatchObject({ action: "unchanged", changes: [] });
        }
    });
});
