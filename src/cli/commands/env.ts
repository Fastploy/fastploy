import path from "node:path";
import { parseEnv } from "node:util";
import { v1Contracts } from "@/shared/contracts/v1";
import { dateFormat } from "@/shared/format/date";
import type { VariableRequestStatusModel } from "@/shared/model/variable-request.model";
import { automaticBuildReason, isBuildVariable } from "@/shared/utils/build-variables.utils";
import { type Api, api } from "../api";
import { type Command, flag, type Input, text } from "../command";
import type { CliContext } from "../context";
import { CliError } from "../errors";
import {
    ENVIRONMENT_OPTION,
    environmentFlag,
    pickService,
    readText,
    type Target,
    targetEnvironment,
    wantedEnvironment,
} from "../workspace";

const { formatDateTime } = dateFormat("UTC");

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const targetOptions = {
    service: { type: "string" },
    ...ENVIRONMENT_OPTION.options,
    preview: { type: "boolean" },
} as const;
const targetHelp = {
    service: "The service's variables; without it, the Environment's shared variables",
    ...ENVIRONMENT_OPTION.help,
    preview: "The service's Preview variables",
};

type Variables = {
    label: string;
    body: { appId?: string; environmentId?: string; preview: boolean };
    apply: string;
};

/** `fastploy deploy` without a service deploys only what the file names. */
function applyHint({ stack }: Target, flag: string, service?: { appId: string; name: string }) {
    const inFile = stack?.services.some(({ appId }) => appId === service?.appId);
    if (inFile || (stack && !service)) return `Run fastploy deploy${flag} to apply it.`;
    if (service) return `Run fastploy deploy ${service.name}${flag} to apply it.`;
    return `Run fastploy deploy SERVICE${flag} for each service that uses it to apply it.`;
}

async function target(context: CliContext, client: Api, input: Input): Promise<Variables> {
    const named = text(input, "service");
    const preview = flag(input, "preview");
    if (preview && !named) throw new CliError("--preview needs --service: only services have Preview variables.");
    const wanted = wantedEnvironment(input);
    const found = await targetEnvironment(context, client, wanted);
    const { environment } = found;
    const service = named ? await pickService(context, client, found, named) : undefined;
    const apply = preview
        ? "Environment Previews read it from their next deployment."
        : applyHint(found, environmentFlag(wanted, found), service);
    if (!service)
        return {
            label: `${environment.name} (shared)`,
            body: { environmentId: environment.id, preview: false },
            apply,
        };
    return {
        label: `${service.name}${preview ? " (Preview)" : ""} in ${environment.name}`,
        body: { appId: service.appId, preview },
        apply,
    };
}

function names(input: Input, min = 1) {
    const given = input.positionals;
    const assignment = given.find((name) => name.includes("="));
    if (assignment)
        throw new CliError(
            'Never pass a value as an argument, where the process list shows it. Pipe it on standard input: printf %s "$VALUE" | fastploy env set NAME.',
            "usage",
        );
    const invalid = given.filter((name) => !NAME.test(name));
    if (invalid.length) throw new CliError(`${invalid.join(", ")}: use letters, digits and underscores.`, "usage");
    if (given.length < min) throw new CliError("Name at least one variable.", "usage");
    return given;
}

/** A service's Preview variables are its own with `preview=true`. */
const previewQuery = (preview: boolean) => (preview ? { preview: "true" as const } : {});

async function read(client: Api, { appId, environmentId = "", preview }: Variables["body"]) {
    if (!appId) return client.call(v1Contracts.listEnvironmentVariables, { params: { environmentId } });
    return client.call(v1Contracts.listAppVariables, { params: { appId }, query: previewQuery(preview) });
}

async function write(client: Api, where: Variables, variables: Record<string, string | null>) {
    const { appId, environmentId = "", preview } = where.body;
    if (!appId)
        return client.call(v1Contracts.setEnvironmentVariables, { params: { environmentId }, body: { variables } });
    return client.call(v1Contracts.setAppVariables, {
        params: { appId },
        query: previewQuery(preview),
        body: { variables },
    });
}

function vaultLine({
    vaultSelection,
    vaultKeys = [],
}: {
    names: string[];
    vaultSelection?: string | null;
    vaultKeys?: string[];
}) {
    if (vaultSelection === "ALL") return "Zeeli Vault: every key of the linked environment";
    return vaultKeys.length ? `Zeeli Vault: ${vaultKeys.join(", ")}` : undefined;
}

function buildingApp(where: Variables) {
    if (where.body.appId) return where.body.appId;
    throw new CliError("Only a service builds: name it with --service to mark what its build reads.", "usage");
}

async function markBuild(client: Api, where: Variables, build: Record<string, boolean>) {
    return client.call(v1Contracts.markBuildVariables, { params: { appId: buildingApp(where) }, body: { build } });
}

/** Shared variables have no `buildVariableNames`, since no build reads them directly. */
function buildMarks({ names, buildVariableNames }: { names: string[]; buildVariableNames?: string[] }) {
    if (!buildVariableNames) return { variables: undefined, lines: names.map((name) => `  ${name}`) };
    const variables = names.map((name) => ({
        name,
        build: isBuildVariable(name, buildVariableNames),
        automatic: automaticBuildReason(name) !== undefined,
    }));
    const lines = variables.map(({ name, build, automatic }) => {
        if (!build) return `  ${name}`;
        return `  ${name} (used at build${automatic ? ", automatic" : ""})`;
    });
    const listed = new Set(names);
    const elsewhere = buildVariableNames.filter((name) => !listed.has(name));
    if (elsewhere.length) lines.push(`Also used at build, from Zeeli Vault or references: ${elsewhere.join(", ")}`);
    return { variables, lines };
}

export const envList: Command = {
    name: "env list",
    changes: false,
    summary: "List variable names and which the build reads; values are never shown",
    options: targetOptions,
    help: targetHelp,
    async run(context, input) {
        const client = api(context);
        const where = await target(context, client, input);
        const result = await read(client, where.body);
        const vault = vaultLine(result);
        const { variables, lines } = buildMarks(result);
        const listed = result.names.length || vault ? lines : ["  (none)"];
        return {
            data: { ...result, ...(variables && { variables }), target: where.label },
            text: [`${where.label}:`, ...listed, ...(vault ? [vault] : [])].join("\n"),
        };
    },
};

export const envBuild: Command = {
    name: "env build",
    changes: true,
    summary: "Mark variables Used at build, or unmark them with --off; other variables reach only the running service",
    usage: "NAME...",
    options: { ...targetOptions, off: { type: "boolean" } },
    help: { ...targetHelp, off: "Unmark them: the build stops reading them" },
    async run(context, input) {
        const marked = names(input);
        const off = flag(input, "off");
        const automatic = marked.filter((name) => automaticBuildReason(name) !== undefined);
        if (off && automatic.length)
            throw new CliError(
                `${automatic.join(", ")}: the build always reads names like these, which frameworks write into the code it builds.`,
                "usage",
            );
        const client = api(context);
        const where = await target(context, client, input);
        const { buildVariableNames } = await markBuild(
            client,
            where,
            Object.fromEntries(marked.map((name) => [name, !off])),
        );
        const verb = off ? "no longer used at build" : "used at build";
        return {
            data: { build: marked, off, buildVariableNames, target: where.label },
            text: `${marked.join(", ")} ${marked.length === 1 ? "is" : "are"} ${verb} for ${where.label}. ${where.apply}`,
        };
    },
};

async function secretValue(context: CliContext, name: string) {
    const value = context.interactive
        ? await context.prompt(`Value for ${name} (hidden): `, { hidden: true })
        : (await context.readStdin()).replace(/\r?\n$/, "");
    if (!value)
        throw new CliError(
            `No value for ${name}. Pipe it on standard input: printf %s "$VALUE" | fastploy env set ${name}.`,
        );
    return value;
}

export const envSet: Command = {
    name: "env set",
    changes: true,
    summary: "Set a variable from standard input, or a hidden prompt in a terminal",
    usage: "NAME",
    options: { ...targetOptions, build: { type: "boolean" }, "no-build": { type: "boolean" } },
    help: {
        ...targetHelp,
        build: "Mark it Used at build: the service's build reads it too",
        "no-build": "Unmark it: only the running service reads it",
    },
    async run(context, input) {
        const [name, ...rest] = names(input);
        if (rest.length) throw new CliError("Set one variable at a time, or several with fastploy env import FILE.");
        const build = buildFlag(input);
        const client = api(context);
        const where = await target(context, client, input);
        // Refused before the value is written, so nothing changes.
        if (build !== undefined) buildingApp(where);
        await write(client, where, { [name]: await secretValue(context, name) });
        if (build === undefined)
            return {
                data: { set: [name], target: where.label },
                text: `Set ${name} for ${where.label}. ${where.apply}`,
            };
        await markBuild(client, where, { [name]: build });
        return {
            data: { set: [name], target: where.label, build },
            text: `Set ${name} for ${where.label}, ${build ? "used" : "not used"} at build. ${where.apply}`,
        };
    },
};

/** Undefined leaves it as it is. */
function buildFlag(input: Input) {
    if (flag(input, "build") && flag(input, "no-build")) throw new CliError("Use --build or --no-build, not both.");
    if (flag(input, "build")) return true;
    return flag(input, "no-build") ? false : undefined;
}

export const envUnset: Command = {
    name: "env unset",
    changes: true,
    summary: "Remove variables",
    usage: "NAME...",
    options: targetOptions,
    help: targetHelp,
    async run(context, input) {
        const removed = names(input);
        const client = api(context);
        const where = await target(context, client, input);
        await write(client, where, Object.fromEntries(removed.map((name) => [name, null])));
        return {
            data: { removed, target: where.label },
            text: `Removed ${removed.join(", ")} from ${where.label}. ${where.apply}`,
        };
    },
};

export const envImport: Command = {
    name: "env import",
    changes: true,
    summary: "Set every variable of a .env file; values stay between the file and Fastploy",
    usage: "FILE",
    options: targetOptions,
    help: targetHelp,
    async run(context, input) {
        const [file] = input.positionals;
        if (!file) throw new CliError("Name the .env file to import.");
        const content = await readText(path.resolve(context.cwd, file));
        if (content === undefined) throw new CliError(`${file} does not exist.`, "not_found");
        const variables = parseEnv(content) as Record<string, string>;
        const imported = Object.keys(variables);
        if (!imported.length) throw new CliError(`${file} has no variables.`);
        if (imported.length > 100)
            throw new CliError(`${file} has ${imported.length} variables; import at most 100 at once.`);
        const client = api(context);
        const where = await target(context, client, input);
        await write(client, where, variables);
        return {
            data: { set: imported, target: where.label },
            text: `Set ${imported.join(", ")} for ${where.label}. ${where.apply}`,
        };
    },
};

async function waitForValues(context: CliContext, client: Api, request: VariableRequestStatusModel, minutes: number) {
    const deadline = context.now() + minutes * 60_000;
    let current = request;
    while (!current.completedAt) {
        if (current.expired) throw new CliError("The request expired before every value was set.", "expired");
        if (context.now() > deadline)
            throw new CliError(
                `Values are still missing after ${minutes} minutes: ${missing(current).join(", ")}.`,
                "timeout",
            );
        await context.sleep(5000);
        current = await client.call(v1Contracts.getVariableRequest, { params: { id: request.id } });
    }
    return current;
}

function missing(request: VariableRequestStatusModel) {
    const set = new Set(request.set);
    return request.names.filter((name) => !set.has(name));
}

export const envRequest: Command = {
    name: "env request",
    changes: true,
    summary: "Create a link where a person enters values you never see",
    usage: "NAME...",
    options: { ...targetOptions, note: { type: "string" }, wait: { type: "boolean" }, timeout: { type: "string" } },
    help: {
        ...targetHelp,
        note: "A line for the person, such as where to find the values",
        wait: "Wait until every value is set",
        timeout: "Minutes to wait (60)",
    },
    async run(context, input) {
        const requested = names(input);
        const client = api(context);
        const where = await target(context, client, input);
        const created = await client.call(v1Contracts.createVariableRequest, {
            body: { ...where.body, names: requested, note: text(input, "note") },
        });
        const intro = `Send this link to a person who has the values for ${where.label}:\n${created.url}\nIt expires ${formatDateTime(created.expiresAt)}. You will only see which names are set.`;
        if (!flag(input, "wait")) return { data: created, text: intro };
        context.log(intro);
        const done = await waitForValues(context, client, created, Number(text(input, "timeout") ?? 60));
        return {
            data: done,
            text: `${requested.join(", ")} ${requested.length === 1 ? "is" : "are"} set. ${where.apply}`,
        };
    },
};
