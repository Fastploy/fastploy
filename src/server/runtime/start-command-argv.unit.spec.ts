import * as fc from "fast-check";
import * as z from "zod";
import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppTemplateModel } from "@/shared/model/app-template.model";
import type { FastployService } from "@/shared/model/fastploy-file.model";
import { clickhouseAppTemplate } from "@/shared/templates/databases/clickhouse.template";
import { mariadbAppTemplate } from "@/shared/templates/databases/mariadb.template";
import { mongodbAppTemplate } from "@/shared/templates/databases/mongodb.template";
import { mysqlAppTemplate } from "@/shared/templates/databases/mysql.template";
import { postgreAppTemplate } from "@/shared/templates/databases/postgres.template";
import { redisAppTemplate } from "@/shared/templates/databases/redis.template";
import { commandWords } from "@/shared/utils/command-words.utils";
import { desiredServices } from "../stacks/file/file-desired-state.utils";
import { serviceCommands } from "../stacks/service-commands.utils";
import { appRuntimeSpec } from "./runtime-spec.utils";

/**
 * An App's command fields before they became an entrypoint and a start command, and the words they ran: what
 * `commandOf` did with them, then what the Agent (`processArgs` in agent/internal/runtime/containerd.go) runs.
 */
type OldCommand = { containerEntrypointJson?: string; containerCommand?: string; containerArgs?: string };

const IMAGE = `ghcr.io/acme/web:1@sha256:${"a".repeat(64)}`;
const IMAGE_CONFIG = { entrypoint: ["docker-entrypoint.sh"], cmd: ["serve", "--port", "80"] };
const words = z.array(z.string());

function oldCommandOf(app: OldCommand) {
    const args = app.containerArgs ? words.parse(JSON.parse(app.containerArgs)) : null;
    if (app.containerEntrypointJson == null) {
        const command = commandWords(app.containerCommand ?? "");
        return { command: command.length ? command : null, args };
    }
    const command = words.parse(JSON.parse(app.containerEntrypointJson));
    if (command.length > 0) return { command, args };
    if (!args?.length) throw new Error("Clearing the image entrypoint requires a nonempty container command.");
    return { command: args, args: [] };
}

function processArgs({ command, args }: { command: string[] | null; args: string[] | null }) {
    if (command && args) return [...command, ...args];
    if (command) return command;
    if (args) return [...IMAGE_CONFIG.entrypoint, ...args];
    return [...IMAGE_CONFIG.entrypoint, ...IMAGE_CONFIG.cmd];
}

/** The command and args the runtime spec carries, which its hash covers. */
const newCommand = (fields: { entrypoint?: string | null; startCommand?: string | null }) => {
    const { command, args } = appRuntimeSpec(createTestApp({ appType: "APP", ...fields }), IMAGE);
    return { command, args };
};

const newArgv = (fields: { entrypoint?: string | null; startCommand?: string | null }, appType = "APP") =>
    processArgs(appRuntimeSpec(createTestApp({ appType, ...fields }), IMAGE));

const OLD_COMMANDS: [string, OldCommand][] = [
    ["none", {}],
    ["a typed command", { containerCommand: 'sh -c "yarn migrate && yarn start"' }],
    ["a typed command on several lines", { containerCommand: "sh -c 'yarn migrate\nyarn start'" }],
    ["a blank typed command", { containerCommand: "  " }],
    ["arguments", { containerArgs: '["--port","8080"]' }],
    ["empty arguments", { containerArgs: "[]" }],
    ["arguments with spaces, quotes and an empty word", { containerArgs: '["a b","it\'s","say \\"hi\\"",""]' }],
    ["an entrypoint", { containerEntrypointJson: '["/entry","--flag"]' }],
    ["an entrypoint and arguments", { containerEntrypointJson: '["/entry"]', containerArgs: '["serve"]' }],
    ["an entrypoint and empty arguments", { containerEntrypointJson: '["/entry"]', containerArgs: "[]" }],
    ["a typed command and arguments", { containerCommand: "redis-server", containerArgs: '["--appendonly","yes"]' }],
    [
        "all three, the typed command unused",
        { containerEntrypointJson: '["/entry"]', containerCommand: "ignored", containerArgs: '["serve"]' },
    ],
    ["an empty entrypoint and arguments", { containerEntrypointJson: "[]", containerArgs: '["/app","run"]' }],
    ["an entrypoint word with $(NAME)", { containerEntrypointJson: '["echo","$(GREETING) world"]' }],
    ["a typed command ending in an escaped space", { containerCommand: "a\\ " }],
    ["a typed command with spaces around it", { containerCommand: "  node server.js\n" }],
    [
        "arguments with U+00A0, U+202F and U+FEFF",
        { containerArgs: JSON.stringify(["b\u00a0``", ",=\ufeff", "x\u202fy"]) },
    ],
    ["an entrypoint with U+2028 and U+3000", { containerEntrypointJson: JSON.stringify(["a\u2028b", "\u3000"]) }],
];

/** Words of every kind of character, JavaScript's whitespace and the characters a command line quotes among them. */
const word = fc.string({ unit: fc.constantFrom(..."a=`$\\'\" \t\n\v\f\r\u00a0\u1680\u2000\u2028\u202f\u3000\ufeffé") });
const oldFields = fc.record(
    {
        containerCommand: fc.string({ unit: fc.constantFrom(..."ab \t\n\u00a0\ufeff") }),
        containerEntrypointJson: fc.array(word, { maxLength: 3 }).map((words) => JSON.stringify(words)),
        containerArgs: fc.array(word, { maxLength: 3 }).map((words) => JSON.stringify(words)),
    },
    { requiredKeys: [] },
);

describe("the words an App runs, once its command fields are an entrypoint and a start command", () => {
    it("stay the same for any words, whatever whitespace they hold", async () => {
        await fc.assert(
            fc.property(oldFields, (old) => {
                let before: string[];
                try {
                    before = processArgs(oldCommandOf(old));
                } catch {
                    return;
                }
                expect(newArgv(serviceCommands(old))).toEqual(before);
                expect(newCommand(serviceCommands(old))).toEqual(oldCommandOf(old));
            }),
            { numRuns: 2000 },
        );
    });

    it.each(OLD_COMMANDS)("stay the same for %s, migrated or read from a service, with the same spec", (_case, old) => {
        expect(newArgv(serviceCommands(old))).toEqual(processArgs(oldCommandOf(old)));
        expect(newCommand(serviceCommands(old))).toEqual(oldCommandOf(old));
    });

    it.each([
        ["an entrypoint list that is no JSON", { containerEntrypointJson: "[oops", containerCommand: "run" }],
        ["arguments that are no list of strings", { containerArgs: '{"a":1}' }],
        ["an empty entrypoint without arguments", { containerEntrypointJson: "[]" }],
    ])("start from what the App names for %s, which no deploy could run", (_case, old) => {
        expect(() => processArgs(oldCommandOf(old))).toThrow();
        expect(() => newArgv(serviceCommands(old))).not.toThrow();
    });
});

/** fastploy.yaml's command keys, and the fields applying a file filled before they were an entrypoint and a start command. */
const OLD_FILES: [string, Pick<FastployService, "command" | "args">, OldCommand][] = [
    ["neither key", {}, {}],
    [
        "a command line",
        { command: 'sh -c "yarn migrate && yarn start"' },
        { containerCommand: 'sh -c "yarn migrate && yarn start"' },
    ],
    ["an exec array", { command: ["node", "server.js"] }, { containerEntrypointJson: '["node","server.js"]' }],
    ["args", { args: ["--port", "8080"] }, { containerArgs: '["--port","8080"]' }],
    ["empty args", { args: [] }, { containerArgs: "[]" }],
    [
        "a command line and args",
        { command: "redis-server", args: ["--appendonly", "yes"] },
        { containerCommand: "redis-server", containerArgs: '["--appendonly","yes"]' },
    ],
    [
        "an exec array and args",
        { command: ["/entry"], args: ["serve", "a b"] },
        { containerEntrypointJson: '["/entry"]', containerArgs: '["serve","a b"]' },
    ],
    [
        "an exec array and empty args",
        { command: ["/entry"], args: [] },
        { containerEntrypointJson: '["/entry"]', containerArgs: "[]" },
    ],
];

describe("a fastploy.yaml service's command and args", () => {
    it.each(OLD_FILES)("run the words they ran for %s", (_case, service, old) => {
        const [desired] = desiredServices(
            { web: { image: "nginx:1", ...service } },
            { github: null, vaultLinked: false, registries: [] },
        );
        const settings = desired?.settings as { entrypoint?: string | null; startCommand?: string | null };
        expect(newArgv(settings)).toEqual(processArgs(oldCommandOf(old)));
    });
});

/** What each database Template's App ran before it had an entrypoint and a start command. */
const OLD_TEMPLATES: [string, AppTemplateModel, OldCommand][] = [
    [
        "PostgreSQL",
        postgreAppTemplate,
        {
            containerArgs:
                '["-c","hba_file=/etc/fastploy/pg_hba.conf","-c","wal_level=replica","-c","summarize_wal=on","-c","max_wal_senders=10","-c","max_replication_slots=10","-c","wal_keep_size=128MB","-c","max_slot_wal_keep_size=2048MB"]',
        },
    ],
    [
        "Redis",
        redisAppTemplate,
        {
            containerCommand: "redis-server",
            containerArgs: '["--requirepass", "$(REDIS_PASSWORD)", "--appendonly", "yes"]',
        },
    ],
    ["MariaDB", mariadbAppTemplate, {}],
    ["MySQL", mysqlAppTemplate, { containerArgs: '["--skip-log-bin"]' }],
    ["MongoDB", mongodbAppTemplate, {}],
    ["ClickHouse", clickhouseAppTemplate, {}],
];

describe("a database Template", () => {
    it.each(OLD_TEMPLATES)("%s runs the words it ran, and an App made before runs them too", (_name, template, old) => {
        const { appModel } = template.templates[0] ?? { appModel: {} };
        const app = appModel as { appType: string; entrypoint?: string | null; startCommand?: string | null };
        const before = processArgs(oldCommandOf(old));
        expect(newArgv(app, app.appType)).toEqual(before);
        expect(newArgv(serviceCommands(old), app.appType)).toEqual(before);
    });

    it("keeps Redis's server in place of its image's entrypoint", () => {
        expect(newArgv({ entrypoint: "redis-server", startCommand: "--appendonly yes" }, "REDIS")).toEqual([
            "redis-server",
            "--appendonly",
            "yes",
        ]);
    });
});
