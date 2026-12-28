import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { v1Contracts } from "@/shared/contracts/v1";
import { type FastployFileIssue, fastployFileJsonSchema, parseFastployFile } from "@/shared/utils/fastploy-file.utils";
import { type Api, api } from "../api";
import { type Command, flag, text } from "../command";
import type { CliContext } from "../context";
import { CliError } from "../errors";
import { fileReference } from "../reference";
import { DEFAULT_FILE, githubRepository, pickEnvironment, readText, repositoryRoot } from "../workspace";

const SCHEMA_COMMENT = "# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json";

export function issueText({ line, path: at, message }: FastployFileIssue) {
    return `  ${[line && `line ${line}`, at].filter(Boolean).join(", ")}: ${message}`;
}

export const validate: Command = {
    name: "validate",
    changes: false,
    summary: "Check the keys and values of fastploy.yaml offline; plan checks the rest",
    usage: "[file]",
    async run(context, input) {
        const file = path.resolve(
            context.cwd,
            input.positionals[0] ?? path.join(repositoryRoot(context.cwd), DEFAULT_FILE),
        );
        const content = await readText(file);
        if (content === undefined)
            throw new CliError(`${file} does not exist. Write it, or run fastploy init for a start.`, "not_found");
        const { file: parsed, issues } = parseFastployFile(content);
        const services = Object.keys(parsed?.services ?? {});
        const name = path.relative(context.cwd, file) || file;
        return {
            data: { file, valid: !issues.length, issues, services },
            text: issues.length
                ? [
                      `${name} has ${issues.length} problem${issues.length === 1 ? "" : "s"}:`,
                      ...issues.map(issueText),
                  ].join("\n")
                : `${name} is valid: ${services.join(", ")}.`,
            exitCode: issues.length ? 1 : 0,
        };
    },
};

type Detected = { folder: string; dependencies: Set<string>; port: number; prismaMigrations: boolean };

const hasApp = (folder: string) => ["package.json", "Dockerfile"].some((name) => existsSync(path.join(folder, name)));

/**
 * The repository root when the app is there, else the one folder below it that holds an app, as an app/ next to a
 * compose.yaml.
 */
async function appFolder(root: string) {
    if (hasApp(root)) return "";
    const folders = (await readdir(root, { withFileTypes: true })).filter(
        (entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules",
    );
    const apps = folders.filter((entry) => hasApp(path.join(root, entry.name)));
    return apps.length === 1 ? apps[0].name : "";
}

async function detect(repository: string): Promise<Detected> {
    const folder = await appFolder(repository);
    const root = path.join(repository, folder);
    const manifest = JSON.parse((await readText(path.join(root, "package.json"))) ?? "{}") as {
        dependencies?: object;
        devDependencies?: object;
    };
    const dependencies = new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
    ]);
    const exposed = (await readText(path.join(root, "Dockerfile")))?.match(/^\s*EXPOSE\s+(\d+)/im)?.[1];
    return {
        folder,
        dependencies,
        port: Number(exposed ?? 3000),
        prismaMigrations: existsSync(path.join(root, "prisma", "migrations")),
    };
}

const DATABASES: [engine: string, packages: string[], reference: string, variable: string][] = [
    [
        "postgres",
        ["pg", "postgres", "@prisma/client", "@neondatabase/serverless", "psycopg2", "psycopg"],
        "db.DATABASE_URL",
        "DATABASE_URL",
    ],
    ["mysql", ["mysql2", "mysql"], "db.DATABASE_URL", "DATABASE_URL"],
    ["mongodb", ["mongodb", "mongoose"], "db.DATABASE_URL", "MONGODB_URI"],
];
const REDIS = ["ioredis", "redis", "bullmq"];
const CLICKHOUSE = ["@clickhouse/client", "@clickhouse/client-web", "clickhouse-connect", "clickhouse-driver"];

function starterFile({ folder, dependencies, port, prismaMigrations }: Detected) {
    const database = DATABASES.find(([, packages]) => packages.some((name) => dependencies.has(name)));
    const redis = REDIS.some((name) => dependencies.has(name));
    const clickhouse = CLICKHOUSE.some((name) => dependencies.has(name));
    const ref = (inner: string) => `\${{${inner}}}`;
    const env = [
        database && `      ${database[3]}: ${ref(database[2])}`,
        redis && `      REDIS_URL: ${ref("cache.URL")}`,
        clickhouse && `      CLICKHOUSE_URL: ${ref("clickhouse.DATABASE_URL")}`,
    ].filter(Boolean);
    return [
        SCHEMA_COMMENT,
        "version: 1",
        "services:",
        "  web:",
        ...(folder ? [`    build: { root: ${folder} }`] : []),
        `    port: ${port}`,
        "    healthcheck: { path: / }",
        ...(prismaMigrations ? ["    predeploy: npx prisma migrate deploy"] : []),
        ...(env.length ? ["    env:", ...env] : []),
        ...(database ? ["", "  db:", `    database: ${database[0]}`, "    volume: 2GB"] : []),
        ...(redis ? ["", "  cache:", "    database: redis"] : []),
        ...(clickhouse ? ["", "  clickhouse:", "    database: clickhouse", "    volume: 2GB"] : []),
        "",
    ].join("\n");
}

async function writeNew(file: string, content: string, force: boolean) {
    if (existsSync(file) && !force) throw new CliError(`${file} exists. Pass --force to replace it.`, "exists");
    await writeFile(file, content);
}

export const init: Command = {
    name: "init",
    changes: true,
    summary: "Write a starting fastploy.yaml from what this repository uses",
    options: { force: { type: "boolean" } },
    help: { force: "Replace an existing fastploy.yaml" },
    async run(context, input) {
        const root = repositoryRoot(context.cwd);
        const content = starterFile(await detect(root));
        const { file: parsed, issues } = parseFastployFile(content);
        if (!parsed) throw new CliError(`The starting file is invalid: ${issues[0]?.message}`);
        const file = path.join(root, DEFAULT_FILE);
        await writeNew(file, content, flag(input, "force"));
        const services = Object.keys(parsed.services);
        return {
            data: { file, services },
            text: `Wrote ${DEFAULT_FILE} with ${services.join(", ")}. Check the port and health check, then run fastploy validate and fastploy link.`,
        };
    },
};

async function pullRequest(context: CliContext, client: Api, environment: { id: string; name: string }) {
    const repository = githubRepository(repositoryRoot(context.cwd));
    if (!repository)
        throw new CliError(
            "This checkout has no GitHub remote named origin. Push it to GitHub first.",
            "no_repository",
        );
    const proposal = await client.call(v1Contracts.exportEnvironmentPullRequest, {
        params: { environmentId: environment.id },
        body: { repository },
    });
    return {
        data: { environment: environment.name, ...proposal },
        text:
            proposal.kind === "pull-request"
                ? `Opened pull request #${proposal.number} adding ${DEFAULT_FILE} from ${environment.name}: ${proposal.url}`
                : `${proposal.reason}\n${proposal.url}`,
    };
}

export const pull: Command = {
    name: "pull",
    changes: true,
    summary: "Write fastploy.yaml from an Environment as it runs today, or open a pull request that adds it",
    options: {
        project: { type: "string" },
        environment: { type: "string" },
        force: { type: "boolean" },
        pr: { type: "boolean" },
    },
    help: {
        project: "Project name or ID",
        environment: "Environment name, slug or ID",
        force: "Replace an existing file",
        pr: "Open a pull request that adds the file to this repository's default branch instead of writing it here",
    },
    async run(context, input) {
        const client = api(context);
        const { environment } = await pickEnvironment(context, client, {
            project: text(input, "project"),
            environment: text(input, "environment"),
        });
        if (flag(input, "pr")) return pullRequest(context, client, environment);
        const exported = await client.call(v1Contracts.exportEnvironment, {
            params: { environmentId: environment.id },
        });
        const file = path.join(repositoryRoot(context.cwd), DEFAULT_FILE);
        await writeNew(file, exported.yaml, flag(input, "force"));
        const gaps = exported.gaps.map(({ app, reason }) => `  ${app}: ${reason}`);
        return {
            data: { file, environment: environment.name, gaps: exported.gaps },
            text: [
                `Wrote ${DEFAULT_FILE} from ${environment.name}.`,
                ...(gaps.length ? ["Left out:", ...gaps] : []),
            ].join("\n"),
        };
    },
};

export const schema: Command = {
    name: "schema",
    changes: false,
    summary: "Print the JSON Schema of fastploy.yaml, or its reference in Markdown",
    options: { markdown: { type: "boolean" } },
    help: { markdown: "Every key with its meaning, references and rules" },
    async run(context, input) {
        if (flag(input, "markdown")) {
            const markdown = fileReference();
            return { data: { markdown }, text: markdown };
        }
        const document = fastployFileJsonSchema(`${context.origin}/schema/v1.json`);
        return { data: document, text: JSON.stringify(document, null, 2) };
    },
};
