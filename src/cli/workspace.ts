import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { v1Contracts } from "@/shared/contracts/v1";
import type { FileStackSummary } from "@/shared/model/stack-api.model";
import type { Api } from "./api";
import { choose, type Input, text } from "./command";
import { type CliContext, readJson, writePrivateJson } from "./context";
import { CliError } from "./errors";

/** It holds no secret, so it may be committed. */
type Link = { projectId: string; environmentId: string; stackId: string };

export const DEFAULT_FILE = "fastploy.yaml";

export function git(cwd: string, args: string[]) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : undefined;
}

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

/** With --environment another Environment of the linked Project, such as staging next to production. */
export async function linkedStack(context: CliContext, client: Api, environment?: string) {
    const root = repositoryRoot(context.cwd);
    const link = await readLink(root);
    if (!link) throw new CliError("This repository is not linked to Fastploy. Run fastploy link.", "not_linked");
    if (!environment) return { root, stack: await readLinkedStack(client, link.stackId) };
    const environments = await client.call(v1Contracts.listEnvironments, { query: { projectId: link.projectId } });
    const match = environments.find((item) => [item.id, item.name, item.slug].includes(environment));
    if (!match)
        throw new CliError(
            `No Environment named ${environment}. Choose one of: ${environments.map(({ name }) => name).join(", ")}.`,
            "not_found",
        );
    const stack = await client
        .call(v1Contracts.getEnvironmentStack, { params: { environmentId: match.id } })
        .catch((error) => {
            if (error instanceof CliError && error.code === "not_found")
                throw new CliError(
                    `${match.name} does not follow a fastploy.yaml, or your group does not cover the whole Project. Run fastploy link --environment ${match.slug}, or ask an admin for the Project.`,
                    "not_linked",
                );
            throw error;
        });
    return { root, stack };
}

/** So the commands its messages suggest act on the same Environment. */
export function environmentFlag(input: Input, stack: FileStackSummary) {
    return text(input, "environment") ? ` --environment ${stack.environment.slug}` : "";
}

/** Once its Environment is deleted, the error says how to link again. */
export async function readLinkedStack(client: Api, stackId: string) {
    return client.call(v1Contracts.getStack, { params: { stackId } }).catch((error) => {
        if (error instanceof CliError && error.code === "not_found")
            throw new CliError(
                "The Environment this repository is linked to no longer exists, or your group does not cover the whole Project. Run fastploy link, with --create to make it again, or ask an admin for the Project.",
                "not_linked",
            );
        throw error;
    });
}

/** `explicit` never assumes the only one, since linking decides where a repository deploys. */
export async function pickEnvironment(
    context: CliContext,
    client: Api,
    wanted: { project?: string; environment?: string; explicit?: boolean },
) {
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
