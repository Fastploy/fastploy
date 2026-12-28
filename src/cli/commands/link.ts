import path from "node:path";
import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import { createEnvironmentModel } from "@/shared/model/environment.model";
import { repositoryPathZodModel } from "@/shared/model/stack.model";
import type { FileStackSummary } from "@/shared/model/stack-api.model";
import { type Api, api } from "../api";
import { type Command, choose, confirm, flag, type Input, type Result, shellWord, text } from "../command";
import type { CliContext } from "../context";
import { CliError } from "../errors";
import {
    DEFAULT_FILE,
    ENVIRONMENT_OPTION,
    environmentStack,
    githubRepository,
    pickEnvironment,
    readLink,
    readText,
    removeLink,
    repositoryRoot,
    type Target,
    targetEnvironment,
    wantedEnvironment,
    writeLink,
} from "../workspace";

function sameRepository(stack: FileStackSummary, repository: { owner: string; name: string }) {
    return (
        stack.repository.owner.toLowerCase() === repository.owner.toLowerCase() &&
        stack.repository.name.toLowerCase() === repository.name.toLowerCase()
    );
}

type Named = { id: string; name: string; slug?: string };

/** The type a new Environment gets from its name, as people name them. */
function environmentType(name: string) {
    if (/prod/i.test(name)) return "PRODUCTION";
    if (/stag/i.test(name)) return "STAGING";
    if (/dev/i.test(name)) return "DEVELOPMENT";
    return "CUSTOM";
}

type Repository = { owner: string; name: string };

/** What only an Environment that follows a file takes. */
const FILE_OPTIONS = ["branch", "path", "auto-deploy", "no-auto-deploy", "previews", "no-previews"];

/** None links only the folder. Anything wrong with the options is refused before the first request. */
function repositoryToFollow(root: string, input: Input): Repository | undefined {
    const asked = FILE_OPTIONS.filter((name) => input.values[name] !== undefined);
    if (flag(input, "no-file")) {
        if (!asked.length) return undefined;
        throw new CliError(
            `--no-file links only this folder, so it does not go with --${asked.join(" or --")}.`,
            "usage",
        );
    }
    toggle(input, "auto-deploy");
    toggle(input, "previews");
    const path = repositoryPathZodModel.optional().safeParse(text(input, "path"));
    if (!path.success) throw new CliError(`--path: ${path.error.issues[0]?.message}`, "usage");
    const repository = githubRepository(root);
    if (!repository && asked.length)
        throw new CliError(
            `--${asked[0]} is for an Environment that follows a fastploy.yaml, and this folder has no GitHub remote named origin. Push it to GitHub first, or leave the option out to link only this folder.`,
            "no_repository",
        );
    return repository;
}

async function chosenCompute(context: CliContext, client: Api, input: Input) {
    const computes = await client.call(v1Contracts.listComputes);
    if (!computes.length)
        throw new CliError(
            "This Organization has no Compute to run on yet. A person connects a Server in the dashboard, under Compute, Add Server; then run this again.",
            "no_compute",
        );
    const wanted = text(input, "compute");
    return (await choose(context, computes, { what: "Compute", how: "with --compute", wanted })).id;
}

/**
 * So an agent can start from an empty Organization. A new Project runs on the given Compute, or the only one.
 * Everything that can refuse the link is checked before the first thing is made. Answers what it made.
 */
async function createMissing(context: CliContext, client: Api, input: Input, repository?: Repository) {
    const projectName = text(input, "project");
    const name = text(input, "environment");
    if (!projectName || !name)
        throw new CliError(
            "--create needs the names of the Project and the Environment, with --project and --environment.",
        );
    const environmentsOf = (projectId: string) => client.call(v1Contracts.listEnvironments, { query: { projectId } });
    const isWanted = (item: Named) => [item.id, item.name, item.slug].includes(name);
    const projects = await client.call(v1Contracts.listProjects);
    const existing = projects.find((item) => [item.id, item.name].includes(projectName));
    const before = existing ? await environmentsOf(existing.id) : [];
    if (before.some(isWanted)) return undefined;
    const type = environmentType(name);
    const valid = createEnvironmentModel.shape.name.safeParse(name);
    if (!valid.success) throw new CliError(`--environment: ${valid.error.issues[0]?.message}`, "usage");
    const beside = text(input, "compute") ? undefined : before[0]?.computeId;
    const computeId = beside ?? (await chosenCompute(context, client, input));
    if (repository) await client.call(v1Contracts.getRepository, { query: repository });

    const project =
        existing ?? (await client.call(v1Contracts.saveProject, { body: { name: projectName, computeId } }));
    // A new Project comes with its Production Environment.
    if (existing || !(await environmentsOf(project.id)).some(isWanted))
        await client.call(v1Contracts.createEnvironment, { body: { projectId: project.id, name, type, computeId } });
    return existing ? `The Environment ${name}` : `The Project ${projectName}`;
}

export const link: Command = {
    name: "link",
    changes: true,
    summary:
        "Link this folder to an Environment, so commands act on it; in a GitHub repository, the Environment also follows its fastploy.yaml",
    options: {
        project: { type: "string" },
        environment: { type: "string" },
        branch: { type: "string" },
        path: { type: "string" },
        "no-file": { type: "boolean" },
        create: { type: "boolean" },
        compute: { type: "string" },
        "auto-deploy": { type: "boolean" },
        "no-auto-deploy": { type: "boolean" },
        previews: { type: "boolean" },
        "no-previews": { type: "boolean" },
    },
    help: {
        project: "Project name or ID",
        environment: "Environment name, slug or ID",
        "no-file":
            "Link only this folder: the Environment does not follow a fastploy.yaml, as in a folder without a GitHub remote",
        create: "Create the Project and Environment when they do not exist yet",
        compute: "The Compute a new Project or Environment runs on (the only one when there is one)",
        branch: "The branch it follows (the repository's default branch); unlink first to change it",
        path: `Where the file is (${DEFAULT_FILE}); unlink first to change it`,
        "auto-deploy": "Deploy every push to the branch whose plan is safe (the default)",
        "no-auto-deploy":
            "Deploy only on request, such as from CI with fastploy deploy, so a push does not deploy twice; also changes an existing link",
        previews:
            "Give each pull request into the branch an Environment Preview: the whole file at its head commit, with fresh databases and the services' Preview variables, deleted when it closes",
        "no-previews": "Stop pull request previews and delete the open ones",
    },
    async run(context, input) {
        const root = repositoryRoot(context.cwd);
        const repository = repositoryToFollow(root, input);
        const client = api(context);
        const created = flag(input, "create") ? await createMissing(context, client, input, repository) : undefined;
        return linkTo(context, client, root, repository, input).catch((error: unknown) => {
            if (!created || !(error instanceof CliError)) throw error;
            const message = `${error.message} ${created} was created; run the same command again to link it.`;
            throw new CliError(message, error.code, error.exitCode, error.details);
        });
    },
};

async function linkTo(
    context: CliContext,
    client: Api,
    root: string,
    repository: Repository | undefined,
    input: Input,
): Promise<Result> {
    const { project, environment } = await pickEnvironment(context, client, {
        project: text(input, "project"),
        environment: text(input, "environment"),
        explicit: true,
    }).catch((error: unknown) => Promise.reject(withCreateHint(error, input)));
    const named = { projectId: project.id, environmentId: environment.id };
    if (!repository) {
        await writeLink(root, named);
        return {
            data: {
                ...named,
                project: project.name,
                environment: { name: environment.name, slug: environment.slug },
                linkFile: "written",
            },
            text: `Linked this folder to ${project.name} / ${environment.name}, in .fastploy/link.json. Commands run here act on it: fastploy status lists its services.`,
        };
    }
    const [stack, kept] = await Promise.all([
        followFile(client, project, environment, repository, input),
        keptLink(client, root, project.id, environment.id),
    ]);
    if (!kept) await writeLink(root, named);
    const vault = await linkZeeliVault(client, root, environment.id);
    const other = kept ? ` --environment ${environment.slug}` : "";
    return {
        data: { ...stack, linkFile: kept ? "kept" : "written", ...(vault && { zeeliVault: vault }) },
        text: [
            `Linked ${repository.owner}/${repository.name}@${stack.repository.branch} to ${project.name} / ${environment.name}.`,
            stack.autoDeploy
                ? `A push to ${stack.repository.branch} deploys by itself when its plan is safe.`
                : "It deploys only on request.",
            ...(stack.previews ? ["Each pull request into it gets an Environment Preview."] : []),
            kept
                ? `.fastploy/link.json still names ${kept.environment.name}: add${other} to act on ${environment.name}, or delete .fastploy/link.json and link again to make ${environment.name} the default.`
                : "Wrote .fastploy/link.json; commit it so teammates and agents share the link.",
            ...(vault ? [zeeliVaultLine(vault)] : []),
            `Next: fastploy deploy${other}.`,
        ].join(" "),
    };
}

function withCreateHint(error: unknown, input: Input) {
    if (!(error instanceof CliError) || error.code !== "not_found" || flag(input, "create")) return error;
    return new CliError(
        `${error.message} Add --create to make it; if it exists, your group may not cover the whole Project.`,
        error.code,
        error.exitCode,
        error.details,
    );
}

function toggle(input: Input, name: string) {
    const on = flag(input, name);
    const off = flag(input, `no-${name}`);
    if (on && off) throw new CliError(`Pass --${name} or --no-${name}, not both.`, "usage");
    return on || (off ? false : undefined);
}

async function settle(client: Api, stack: FileStackSummary, input: Input) {
    const autoDeploy = toggle(input, "auto-deploy");
    const previews = toggle(input, "previews");
    let settled = stack;
    if (autoDeploy !== undefined && autoDeploy !== settled.autoDeploy)
        settled = await client.call(v1Contracts.setStackSettings, {
            params: { stackId: stack.id },
            body: { autoDeploy },
        });
    if (previews !== undefined && previews !== settled.previews)
        settled = await client.call(v1Contracts.setStackPreviews, {
            params: { stackId: stack.id },
            body: { enabled: previews },
        });
    return settled;
}

/** Linking again changes neither, so what was asked would be lost. */
function assertSameFile(existing: FileStackSummary, project: Named, environment: Named, input: Input) {
    const { branch, path: file } = existing.repository;
    const inRepository = (value: string) => value.trim().replace(/^\.\//, "");
    const sameFile = inRepository(text(input, "path") ?? file) === inRepository(file);
    if (sameFile && (text(input, "branch") ?? branch) === branch) return;
    throw new CliError(
        `${environment.name} already follows ${file} on ${branch}. Unlink it first with fastploy unlink --project ${shellWord(project.name)} --environment ${shellWord(environment.slug ?? environment.name)}, then link again; its services keep running.`,
        "already_linked",
    );
}

async function followFile(
    client: Api,
    project: Named,
    environment: Named,
    repository: { owner: string; name: string },
    input: Input,
): Promise<FileStackSummary> {
    const autoDeploy = toggle(input, "auto-deploy");
    const existing = await environmentStack(client, environment.id);
    if (existing && !sameRepository(existing, repository))
        throw new CliError(
            `${environment.name} already follows ${existing.repository.owner}/${existing.repository.name}. Unlink it first with fastploy unlink or in the dashboard, or link only this folder with --no-file.`,
            "linked_elsewhere",
        );
    if (existing) assertSameFile(existing, project, environment, input);
    const stack =
        existing ??
        (await client.call(v1Contracts.linkStack, {
            body: {
                environmentId: environment.id,
                repository,
                branch: text(input, "branch"),
                path: text(input, "path"),
                autoDeploy,
            },
        }));
    return settle(client, stack, input);
}

/** Linking Staging next to Production keeps Production the default, and `--environment staging` reaches Staging. */
async function keptLink(client: Api, root: string, projectId: string, environmentId: string) {
    const current = await readLink(root);
    if (current?.projectId !== projectId || current.environmentId === environmentId) return undefined;
    return environmentStack(client, current.environmentId);
}

export const unlink: Command = {
    name: "unlink",
    changes: true,
    summary:
        "Stop an Environment from following this repository's fastploy.yaml, and forget the folder's link to it; its services keep running",
    ...ENVIRONMENT_OPTION,
    async run(context, input) {
        const client = api(context);
        const target = await targetEnvironment(context, client, wantedEnvironment(input));
        const { root, stack, environment } = target;
        const linked = (await readLink(root))?.environmentId === environment.id;
        if (!stack) return unlinkFolder(target, linked);
        const source = `${stack.repository.owner}/${stack.repository.name}`;
        await confirm(context, `Stop ${stack.environment.name} from following ${source}? Its services keep running.`);
        await client.call(v1Contracts.unlinkStack, { params: { stackId: stack.id } });
        if (linked) await removeLink(root);
        return {
            data: { stackId: stack.id, environment: stack.environment, removedLink: linked },
            text: `${stack.environment.name} no longer follows ${source}; its services keep running.${linked ? " Removed .fastploy/link.json; commit that." : ""}`,
        };
    },
};

async function unlinkFolder({ root, environment: { name, slug } }: Target, linked: boolean) {
    if (!linked)
        throw new CliError(
            `${name} does not follow a fastploy.yaml and this folder is not linked to it.`,
            "not_linked",
        );
    await removeLink(root);
    return {
        data: { environment: { name, slug }, removedLink: true },
        text: `This folder is no longer linked to ${name}; its services keep running.`,
    };
}

type ZeeliVaultOutcome = OutputOf<typeof v1Contracts.linkZeeliVault> | { problem: string };

/**
 * A repository with `.zeeli-vault.json` has its Environment read Vault, linked through the Organization's installation
 * to the Vault environment named like the Environment. A problem is reported, not fatal.
 */
async function linkZeeliVault(
    client: Api,
    root: string,
    environmentId: string,
): Promise<ZeeliVaultOutcome | undefined> {
    const text = await readText(path.join(root, ".zeeli-vault.json"));
    if (text === undefined) return undefined;
    const vaultProjectId = vaultProjectOf(text);
    try {
        return await client.call(v1Contracts.linkZeeliVault, {
            params: { environmentId },
            body: vaultProjectId ? { vaultProjectId } : {},
        });
    } catch (error) {
        if (!(error instanceof CliError)) throw error;
        return { problem: error.message };
    }
}

function vaultProjectOf(text: string): string | undefined {
    try {
        const { projectId } = JSON.parse(text) as { projectId?: unknown };
        return typeof projectId === "string" && projectId ? projectId : undefined;
    } catch {
        return undefined;
    }
}

function zeeliVaultLine(vault: ZeeliVaultOutcome) {
    return "problem" in vault
        ? `Zeeli Vault is not linked: ${vault.problem}`
        : `Secrets come from Zeeli Vault ${vault.vaultProjectName} / ${vault.vaultEnvironmentName}.`;
}
