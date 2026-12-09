import path from "node:path";
import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import type { FileStackSummary } from "@/shared/model/stack-api.model";
import { type Api, api } from "../api";
import { type Command, choose, confirm, flag, type Input, text } from "../command";
import { CliError } from "../errors";
import {
    DEFAULT_FILE,
    githubRepository,
    linkedStack,
    pickEnvironment,
    readLink,
    readLinkedStack,
    readText,
    removeLink,
    repositoryRoot,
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

/** So an agent can start from an empty Organization. A new Project runs on the given Compute, or the only one. */
async function createMissing(
    context: Parameters<Command["run"]>[0],
    client: Api,
    input: Parameters<Command["run"]>[1],
) {
    const projectName = text(input, "project");
    const environmentName = text(input, "environment");
    if (!projectName || !environmentName)
        throw new CliError(
            "--create needs the names of the Project and the Environment, with --project and --environment.",
        );
    const compute = async () => {
        const computes = await client.call(v1Contracts.listComputes);
        if (!computes.length)
            throw new CliError(
                "This Organization has no Compute to run on yet. A person connects a Server in the dashboard, under Compute, Add Compute; then run this again.",
                "no_compute",
            );
        return choose(context, computes, { what: "Compute", how: "with --compute", wanted: text(input, "compute") });
    };
    const projects = await client.call(v1Contracts.listProjects);
    const project =
        projects.find((item) => [item.id, item.name].includes(projectName)) ??
        (await client.call(v1Contracts.saveProject, {
            body: { name: projectName, computeId: (await compute()).id },
        }));
    const environments = await client.call(v1Contracts.listEnvironments, { query: { projectId: project.id } });
    if (environments.some((item) => [item.id, item.name, item.slug].includes(environmentName))) return;
    await client.call(v1Contracts.createEnvironment, {
        body: {
            projectId: project.id,
            name: environmentName,
            type: environmentType(environmentName),
            computeId: text(input, "compute") || !environments[0] ? (await compute()).id : environments[0].computeId,
        },
    });
}

export const link: Command = {
    name: "link",
    changes: true,
    summary: "Deploy this repository's fastploy.yaml to an Environment",
    options: {
        project: { type: "string" },
        environment: { type: "string" },
        branch: { type: "string" },
        path: { type: "string" },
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
        create: "Create the Project and Environment when they do not exist yet",
        compute: "The Compute a new Project or Environment runs on (the only one when there is one)",
        branch: "The branch it follows (the repository's default branch)",
        path: `Where the file is (${DEFAULT_FILE})`,
        "auto-deploy": "Deploy every push to the branch whose plan is safe (the default)",
        "no-auto-deploy":
            "Deploy only on request, such as from CI with fastploy deploy, so a push does not deploy twice; also changes an existing link",
        previews:
            "Give each pull request into the branch an Environment Preview: the whole file at its head commit, with fresh databases and the services' Preview variables, deleted when it closes",
        "no-previews": "Stop pull request previews and delete the open ones",
    },
    async run(context, input) {
        const root = repositoryRoot(context.cwd);
        const repository = githubRepository(root);
        if (!repository)
            throw new CliError(
                "This checkout has no GitHub remote named origin. Push it to GitHub first.",
                "no_repository",
            );
        const client = api(context);
        if (flag(input, "create")) await createMissing(context, client, input);
        const { project, environment } = await pickEnvironment(context, client, {
            project: text(input, "project"),
            environment: text(input, "environment"),
            explicit: true,
        }).catch((error: unknown) => Promise.reject(withCreateHint(error, input)));
        const [stack, kept] = await Promise.all([
            followFile(client, environment, repository, input),
            keptLink(client, root, project.id, environment.id),
        ]);
        if (!kept) await writeLink(root, { projectId: project.id, environmentId: environment.id, stackId: stack.id });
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
    },
};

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

async function followFile(
    client: Api,
    environment: Named,
    repository: { owner: string; name: string },
    input: Input,
): Promise<FileStackSummary> {
    const autoDeploy = toggle(input, "auto-deploy");
    const existing = await client
        .call(v1Contracts.getEnvironmentStack, { params: { environmentId: environment.id } })
        .catch((error) =>
            error instanceof CliError && error.code === "not_found" ? undefined : Promise.reject(error),
        );
    if (existing && !sameRepository(existing, repository))
        throw new CliError(
            `${environment.name} already follows ${existing.repository.owner}/${existing.repository.name}. Unlink it in the dashboard first.`,
            "linked_elsewhere",
        );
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
    return readLinkedStack(client, current.stackId).catch((error: unknown) =>
        error instanceof CliError && error.code === "not_linked" ? undefined : Promise.reject(error),
    );
}

export const unlink: Command = {
    name: "unlink",
    changes: true,
    summary: "Stop an Environment from following this repository's fastploy.yaml; its services keep running",
    options: { environment: { type: "string" } },
    help: { environment: "Another Environment of the linked Project" },
    async run(context, input) {
        const client = api(context);
        const { root, stack } = await linkedStack(context, client, text(input, "environment"));
        const source = `${stack.repository.owner}/${stack.repository.name}`;
        await confirm(context, `Stop ${stack.environment.name} from following ${source}? Its services keep running.`);
        await client.call(v1Contracts.unlinkStack, { params: { stackId: stack.id } });
        const removed = (await readLink(root))?.stackId === stack.id;
        if (removed) await removeLink(root);
        return {
            data: { stackId: stack.id, environment: stack.environment, removedLink: removed },
            text: `${stack.environment.name} no longer follows ${source}; its services keep running.${removed ? " Removed .fastploy/link.json; commit that." : ""}`,
        };
    },
};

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
