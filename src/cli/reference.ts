import {
    credentialNameSuffixesText,
    databaseEngines,
    engineTemplate,
    sizeText,
} from "@/shared/model/fastploy-file.model";
import { OFFERED_POSTGRES_EXTENSIONS } from "@/shared/model/postgres-database.model";
import { databaseVersionsOf } from "@/shared/templates/database-versions";
import { fastployFileJsonSchema } from "@/shared/utils/fastploy-file.utils";
import type { Command } from "./command";
import { CLI_VERSION } from "./context";

type Schema = { description?: string; properties?: Record<string, Schema>; additionalProperties?: Schema };

const EXAMPLE = `# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json
version: 1
services:
  web:
    port: 3000
    domains: [shop.example.com, shop.example.com/api]
    replicas: 2
    healthcheck: { path: /health }
    predeploy: yarn prisma migrate deploy
    env:
      DATABASE_URL: \${{db.DATABASE_URL}}
      REDIS_URL: \${{cache.URL}}
    secrets: [STRIPE_SECRET_KEY]
    cronJobs:
      nightly-report: { schedule: "0 6 * * *", command: yarn report }

  worker:
    command: yarn worker
    env:
      DATABASE_URL: \${{db.DATABASE_URL}}

  db:
    database: postgres
    volume: 2GB
    backup: { schedule: "0 3 * * *", keep: 14 }

  cache:
    database: redis

environments:
  staging:
    services:
      web: { domains: [staging.shop.example.com], replicas: 1 }`;

const REFERENCES = `## References

\`\${{service.NAME}}\` in \`env\` reads a variable another service of the Environment offers, when a deployment starts; \`\${{environment.NAME}}\` reads a shared variable of the Environment. A reference to a missing service, or to a variable that service does not offer, fails the deployment. A shared variable that is not set delivers an empty value, and the deployment log warns about it.

| Service | Offers |
| --- | --- |
| Any | Its own variables, \`HOST\` (its private domain), \`PORT\` (its first port), \`URL\` (its first domain) and \`PUBLIC_HOST\` (that domain without \`https://\`) |
| postgres, mysql, mariadb, mongodb, clickhouse | \`DATABASE_URL\`, \`USER\`, \`PASSWORD\`, \`DATABASE\`, \`PORT\` |
| clickhouse | \`DATABASE_URL\` is its HTTP interface, \`http://USER:PASSWORD@HOST:8123/default\`; its native protocol listens on 9000 |
| postgres with \`pooler\` | \`POOLED_URL\`, through PgBouncer in transaction mode; keep \`DATABASE_URL\` for migrations |
| redis | \`URL\`, \`PASSWORD\`, \`PORT\` |`;

const RULES = `## Rules

- A service is built from the repository unless it has \`image\` or \`database\`; give at most one of \`build\`, \`image\` and \`database\`.
- \`image\` fixes a service's repository, such as \`ghcr.io/acme/web\`, with an optional default tag (\`latest\` without one). CI deploys the tag it pushed with \`fastploy deploy --image web=TAG\`, without a commit or a build; the service keeps that tag in its Environment until another deploy names one or the file's \`image\` changes. Another repository is refused.
- Service names are lowercase letters, digits and hyphens, start with a letter, and have at most 40 characters. \`environment\` is reserved.
- \`registry\` names a Registry connection and needs \`image\`; without it, the connection that matches the image most closely pulls it.
- \`port\` or \`ports\`, not both; \`replicas\` or \`autoscale\`, not both. \`autoscale\` needs \`resources.cpu\`, the reservation its target is a share of, also as an Environment's override leaves it.
- Databases do not take \`build\`, \`command\`, \`args\`, \`port\`, \`ports\`, \`domains\`, \`expose\`, \`protection\`, \`replicas\`, \`autoscale\`, \`predeploy\` or \`cronJobs\`; only databases take \`volume\` and \`backup\`.
- Only PostgreSQL takes \`pooler\` and \`extensions\`. Extensions are the ones Fastploy's PostgreSQL ships: ${OFFERED_POSTGRES_EXTENSIONS.map((name) => `\`${name}\``).join(", ")}.
- A name is either in \`env\` or in \`secrets\`. Literals that look like credentials, and literals under names ending in ${credentialNameSuffixesText}, are refused.
- Schedules are five-field cron expressions in UTC.
- Unknown keys, duplicate keys, merge keys and custom tags are errors, reported with their line.
- The file never names a Project or an Environment: \`fastploy link\` decides where it deploys, and \`environments.<slug>\` changes a service for one Environment.
- Deploying never deletes data by itself: shrinking or removing a Volume and changing a service's kind are blocked, and a service removed from the file keeps running until someone deletes it.
- The file is the source of truth. A dashboard change to what it sets opens a pull request that writes it to the file, or lasts as an override until the file applies again; an agent changes the file. Everything the file leaves out stays a dashboard setting.`;

function table(properties: Record<string, Schema>) {
    return [
        "| Key | Meaning |",
        "| --- | --- |",
        ...Object.entries(properties).map(
            ([key, value]) => `| \`${key}\` | ${(value.description ?? "").replaceAll("|", "\\|")} |`,
        ),
    ];
}

/** Generated from the model the server validates with. */
export function fileReference() {
    const schema = fastployFileJsonSchema("https://app.fastploy.com/schema/v1.json") as Schema;
    const top = schema.properties ?? {};
    const service = top.services?.additionalProperties?.properties ?? {};
    const engines = Object.keys(databaseEngines).map((engine) => {
        const template = engineTemplate(engine);
        const versions = template ? databaseVersionsOf(template).map(({ value }) => value) : [];
        const minimum = template?.minimumVolumeSize;
        return `\`${engine}\` (${versions.join(" or ")}${minimum ? `, a volume of at least ${sizeText(minimum)}` : ""})`;
    });
    return [
        "# fastploy.yaml keys",
        "",
        "Generated from the model Fastploy validates with; `fastploy validate` checks a file against it offline, and `fastploy schema` prints the JSON Schema.",
        "",
        "```yaml",
        EXAMPLE,
        "```",
        "",
        "## Top level",
        "",
        ...table(top),
        "",
        "## Service keys",
        "",
        ...table(service),
        "",
        `Database engines and the versions Fastploy runs, the recommended first: ${engines.join(", ")}.`,
        "",
        REFERENCES,
        "",
        RULES,
        "",
    ].join("\n");
}

function usageLine(command: Pick<Command, "name" | "usage">) {
    return `fastploy ${command.name}${command.usage ? ` ${command.usage}` : ""}`;
}

/** After `--` the CLI reads no option. */
export function usageWithOptions(command: Pick<Command, "name" | "usage">) {
    const [own, ...rest] = usageLine(command).split(/ (?=\[?-- )/);
    return [own, "[options]", ...rest].join(" ");
}

type Described = Pick<Command, "options" | "help">;

function optionList({ options = {}, help = {} }: Described) {
    return Object.entries(options).map(([name, option]) => ({
        name: `--${name}`,
        type: option.type,
        ...(option.short && { short: `-${option.short}` }),
        ...(option.multiple && { multiple: true }),
        help: help[name] ?? "",
    }));
}

export function commandMetadata(command: Command) {
    const { name, summary, changes } = command;
    return { name, summary, usage: usageLine(command), changes, options: optionList(command) };
}

const EXIT_CODES = {
    0: "Success",
    1: "Failure, or a negative result such as an invalid file or a failed deployment; the output names the fix",
    2: "A person must confirm; run again with --yes once they agree",
    3: "Not logged in, or the login or key was refused",
    4: "A deployment failed at its build, or its image could not be pulled",
    5: "A deployment failed at its pre-deploy command",
    6: "A deployment's new Replicas never became ready: they crashed or failed their health check",
    7: "Waiting ran out (--timeout); the deployment may still finish, and fastploy status --commit SHA --wait follows it",
};

/** So an agent knows what it may run without asking. */
export function helpMetadata(commands: Command[], global: Described) {
    return {
        version: CLI_VERSION,
        globalOptions: optionList(global),
        exitCodes: EXIT_CODES,
        commands: commands.map(commandMetadata),
    };
}

function optionRows(command: Command) {
    return optionList(command).map(({ name, type, short, help }) => {
        const value = type === "string" ? " <value>" : "";
        return `| \`${name}${value}\`${short ? `, \`${short}\`` : ""} | ${help} |`;
    });
}

function commandSection(command: Command) {
    const rows = optionRows(command);
    return [
        `## fastploy ${command.name}`,
        "",
        `${command.summary}.${command.changes ? "" : " Changes nothing."}`,
        "",
        "```sh",
        rows.length ? usageWithOptions(command) : usageLine(command),
        "```",
        ...(rows.length ? ["", "| Option | Meaning |", "| --- | --- |", ...rows] : []),
        "",
    ];
}

/** Generated from the commands themselves for the docs and `fastploy help --markdown`. */
export function commandReference(commands: Command[], globalHelp: string[]) {
    return [
        "# CLI commands",
        "",
        "Generated from the CLI itself; `fastploy <command> --help` prints the same for one command, and `fastploy help --json` prints every command as JSON, with whether it changes anything.",
        "",
        globalHelp.join(" "),
        "",
        ...commands.flatMap(commandSection),
    ].join("\n");
}
