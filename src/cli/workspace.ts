import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { v1Contracts } from "@/shared/contracts/v1";
import type { FileStackSummary } from "@/shared/model/stack-api.model";
import { type Api, api } from "./api";
import { type Command, choose, type Input, shellWord, text } from "./command";
import { type CliContext, readJson, writePrivateJson } from "./context";
import { CliError } from "./errors";

/** It holds no secret, so it may be committed. */
type Link = { projectId: string; environmentId: string };

export const DEFAULT_FILE = "fastploy.yaml";

export function git(cwd: string, args: string[]) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : undefined;
}

/** The folder itself outside a Git repository. */
export function repositoryRoot(cwd: string) {
    return git(cwd, ["rev-parse", "--show-toplevel"]) ?? cwd;
}

/** From `git@github.com:owner/name.git` or an HTTPS URL. */
export function githubRepository(cwd: string) {
    const remote = git(cwd, ["remote", "get-url", "origin"]);
    const match = remote?.match(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    return match ? { owner: match[1], name: match[2] } : undefined;
}

function linkFile(root: string) {
    return path.join(root, ".fastploy", "link.json");
}

export function readLink(root: string) {
    return readJson<Link>(linkFile(root));
}

export function writeLink(root: string, link: Link) {
    return writePrivateJson(linkFile(root), link);
}

export function removeLink(root: string) {
    return rm(linkFile(root), { force: true });
}

export async function readText(file: string) {
    try {
        return await readFile(file, "utf8");
    } catch {
        return undefined;
    }
}

export const ENVIRONMENT_OPTION = {
    options: { project: { type: "string" }, environment: { type: "string" } },
    help: {
        project: "Project name or ID, in a folder that is not linked or instead of the linked Project",
        environment: "Another Environment of the Project, by its name, slug or ID",
    },
} satisfies Pick<Command, "options" | "help">;

type Wanted = { project?: string; environment?: string };

export function wantedEnvironment(input: Input): Wanted {
    return { project: text(input, "project"), environment: text(input, "environment") };
}

/** The Environment a command acts on, with its Stack when it follows a fastploy.yaml. */
export type Target = {
    root: string;
    projectId: string;
    environment: { id: string; name: string; slug: string };
    stack?: FileStackSummary;
};

const notFound = (error: unknown) => {
    if (error instanceof CliError && error.code === "not_found") return undefined;
    throw error;
};

/** None also for a person whose group does not cover the whole Project, who still reaches its Apps by name. */
export async function environmentStack(client: Api, environmentId: string) {
    return client.call(v1Contracts.getEnvironmentStack, { params: { environmentId } }).catch(notFound);
}

/** By --project and --environment, else by the folder's link; neither needs a repository or a fastploy.yaml. */
export async function targetEnvironment(context: CliContext, client: Api, wanted: Wanted = {}): Promise<Target> {
    const root = repositoryRoot(context.cwd);
    const link = await readLink(root);
    if (link && !wanted.project && !wanted.environment) {
        const { projectId } = link;
        const stack = await environmentStack(client, link.environmentId);
        if (stack) return { root, projectId, environment: { ...stack.environment, id: stack.environmentId }, stack };
        return { root, projectId, environment: await environmentOf(context, client, projectId, wanted, link) };
    }
    const projectId = wanted.project ? await projectNamed(context, client, wanted.project) : link?.projectId;
    if (!projectId)
        throw new CliError(
            "This folder is not linked to Fastploy. Run fastploy link, or name the Environment with --project and --environment.",
            "not_linked",
        );
    const environment = await environmentOf(context, client, projectId, wanted, link);
    return { root, projectId, environment, stack: await environmentStack(client, environment.id) };
}

async function projectNamed(context: CliContext, client: Api, wanted: string) {
    const projects = await client.call(v1Contracts.listProjects);
    return (await choose(context, projects, { what: "Project", how: "with --project", wanted })).id;
}

/** The one named, else the linked one, else the Project's only one. */
async function environmentOf(context: CliContext, client: Api, projectId: string, wanted: Wanted, link?: Link) {
    const inLinked = link?.projectId === projectId;
    const environments =
        (await client.call(v1Contracts.listEnvironments, { query: { projectId } }).catch(notFound)) ?? [];
    const linked = inLinked && !wanted.environment;
    const found = linked && environments.find(({ id }) => id === link.environmentId);
    if (found) return found;
    if (linked || (inLinked && !environments.length))
        throw new CliError(
            "The Environment this folder is linked to no longer exists, or your group does not cover its Project. Run fastploy link, with --create to make it again, or ask an admin for the Project.",
            "not_linked",
        );
    return choose(context, environments, {
        what: "Environment",
        how: "with --environment",
        wanted: wanted.environment,
    });
}

/** For the commands that read or apply the Environment's fastploy.yaml. */
export async function linkedStack(context: CliContext, client: Api, wanted: Wanted) {
    return withStack(await targetEnvironment(context, client, wanted));
}

export function withStack({ root, environment, stack }: Target) {
    if (stack) return { root, stack };
    throw new CliError(
        `${environment.name} does not follow a fastploy.yaml, or your group does not cover the whole Project. Run fastploy link --environment ${environment.slug} in the GitHub repository that has the file, or ask an admin for the Project. Commands that name a service work without the file, such as fastploy deploy SERVICE.`,
        "not_linked",
    );
}

/** So the commands its messages suggest act on the same Environment. */
export function environmentFlag(wanted: Wanted, { environment }: { environment: { slug: string } }) {
    if (!wanted.project && !wanted.environment) return "";
    const project = wanted.project ? ` --project ${shellWord(wanted.project)}` : "";
    return `${project} --environment ${environment.slug}`;
}

/** `environment` is the flags that make another command act on the same one. */
export async function linkedService(context: CliContext, input: Input) {
    const client = api(context);
    const wanted = wantedEnvironment(input);
    const target = await targetEnvironment(context, client, wanted);
    const service = await pickService(context, client, target, input.positionals[0]);
    return { client, service, environment: environmentFlag(wanted, target) };
}

/**
 * Every App of the Environment by its name, also one made outside the file, such as by `db create` or in the
 * dashboard. Without a name, the file's services when the Environment follows one.
 */
export async function pickService(context: CliContext, client: Api, target: Target, wanted?: string) {
    const inFile = (target.stack?.services ?? []).map((item) => ({ ...item, id: item.appId }));
    const named = (item: { id: string; name: string }) => item.id === wanted || item.name === wanted;
    const enough = target.stack && (!wanted || inFile.some(named));
    const services = enough ? inFile : [...inFile, ...(await appsOutsideTheFile(client, target))];
    if (wanted && !services.some(named)) throw unknownService(target, wanted, services);
    return choose(context, services, { what: "service", how: "by its name as the first argument", wanted });
}

function unknownService({ environment, stack }: Target, wanted: string, services: { name: string }[]) {
    const known = services.map(({ name }) => name).join(", ") || "none yet";
    return new CliError(
        stack
            ? `${environment.name} has no service ${wanted} yet; its services: ${known}. A service that is only in fastploy.yaml exists once fastploy deploy ran, which creates it and stops to wait for its secrets.`
            : `${environment.name} has no service ${wanted}; its services: ${known}.`,
        "not_found",
    );
}

export async function appsOutsideTheFile(client: Api, { projectId, environment, stack }: Target) {
    const inFile = new Set(stack?.services.map(({ appId }) => appId));
    const apps = await client.call(v1Contracts.listApps, { query: { projectId } });
    return apps
        .filter((app) => app.environmentId === environment.id && !app.deletionStatus && !inFile.has(app.id))
        .map((app) => ({
            id: app.id,
            appId: app.id,
            name: app.name,
            appType: app.appType,
            urls: app.domains.map(
                ({ hostname, pathPrefix }) => `https://${hostname}${pathPrefix === "/" ? "" : pathPrefix}`,
            ),
        }));
}

/** `explicit` never assumes the only one, since linking decides where a repository deploys. */
export async function pickEnvironment(context: CliContext, client: Api, wanted: Wanted & { explicit?: boolean }) {
    const [link, projects] = await Promise.all([
        readLink(repositoryRoot(context.cwd)),
        client.call(v1Contracts.listProjects),
    ]);
    const project = await choose(context, projects, {
        what: "Project",
        how: "with --project",
        explicit: wanted.explicit,
        wanted:
            wanted.project ?? (link && projects.some(({ id }) => id === link.projectId) ? link.projectId : undefined),
    });
    const environments = await client.call(v1Contracts.listEnvironments, { query: { projectId: project.id } });
    const environment = await choose(context, environments, {
        what: "Environment",
        how: "with --environment",
        explicit: wanted.explicit,
        wanted: wanted.environment ?? (link?.projectId === project.id ? link.environmentId : undefined),
    });
    return { project, environment };
}
