import { randomBytes } from "node:crypto";
import type { Stack } from "@prisma/client";
import * as z from "zod";
import { DEFAULT_FILE_PATH } from "@/shared/model/fastploy-file.model";
import type { FileProposal } from "@/shared/model/file-proposal.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { parseFastployFile } from "@/shared/utils/fastploy-file.utils";
import dataAccess from "../../adapters/db.client";
import githubAppAdapter, { GitHubRequestError } from "../../adapters/github-app.adapter";
import githubAppService, { type GitHubRepositorySelection } from "../../connections/github-app.service";
import fileExportService, { exportService } from "./file-export.service";
import { type FilePatch, patchFile, patchLines, proposalTitle, removePatches, writePatches } from "./file-patch.utils";
import fileStackService from "./file-stack.service";
import fileStateService from "./file-state.service";

type Members = { serviceName: string; fields: string[] }[];

type Proposal = {
    base: string;
    from?: string;
    path: string;
    content: string;
    blobSha?: string;
    title: string;
    body: string;
    editUrl: string;
    editHint: string;
    planCheck?: boolean;
};

const readOnly = (error: unknown) => error instanceof GitHubRequestError && error.status === 403;

const parse = (text: string) => z.array(z.string()).parse(JSON.parse(text));

const canPostChecks = (permissions: unknown) => z.object({ checks: z.literal("write") }).safeParse(permissions).success;

/** Apostrophes dropped so "site's" stays "sites". */
const proposalBranch = (title: string) =>
    `fastploy/${title
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 40)
        .replace(/-+$/, "")}-${randomBytes(3).toString("hex")}`;

/**
 * The file stays the source of truth while nothing in the dashboard is read-only. Merging is the review: the merge's
 * push applies a safe plan.
 */
class FileProposalService {
    async proposeFileChanges(
        organizationId: string,
        appId: string,
        input: { fields: string[]; mode: "write" | "remove" },
        author: string,
    ): Promise<FileProposal> {
        const member = await dataAccess.client.stackMember.findFirst({
            where: { appId, stack: { organizationId, configurationMode: "FILE" } },
            select: { stackId: true, serviceName: true, managedFields: true },
        });
        if (!member) throw new ServiceException("This App does not follow a fastploy.yaml.");
        const managed = new Set(parse(member.managedFields));
        const unknown = input.fields.filter((field) => !managed.has(field));
        if (unknown.length)
            throw new ServiceException(`fastploy.yaml does not set ${unknown.join(", ")} for ${member.serviceName}.`);
        const members = [{ serviceName: member.serviceName, fields: input.fields }];
        return this.propose(organizationId, member.stackId, members, input.mode, author);
    }

    async proposeDriftToFile(organizationId: string, stackId: string, author: string): Promise<FileProposal> {
        const members = await dataAccess.client.stackMember.findMany({
            where: { stackId, stack: { organizationId } },
            select: { serviceName: true, overriddenFields: true },
            orderBy: { sortOrder: "asc" },
        });
        const drifted = members
            .map(({ serviceName, overriddenFields }) => ({ serviceName, fields: parse(overriddenFields) }))
            .filter(({ fields }) => fields.length);
        if (!drifted.length) throw new ServiceException("Nothing here differs from fastploy.yaml.");
        return this.propose(organizationId, stackId, drifted, "write", author);
    }

    async exportEnvironmentToRepository(
        organizationId: string,
        environmentId: string,
        repository: { githubAppInstallationId: string; githubRepositoryId: string },
        author: string,
    ): Promise<FileProposal> {
        const environment = await dataAccess.client.environment.findFirst({
            where: { id: environmentId, organizationId },
            select: { name: true },
        });
        if (!environment) throw new ServiceException("Environment not found.");
        const found = (
            await githubAppService.listRepositories(organizationId, repository.githubAppInstallationId)
        ).find(({ id }) => id === repository.githubRepositoryId);
        if (!found)
            throw new ServiceException(
                "Fastploy's GitHub App cannot reach that repository. Add it to its access in GitHub.",
            );
        const selection = {
            githubAppInstallationId: repository.githubAppInstallationId,
            githubRepositoryId: found.id,
            githubRepositoryOwner: found.owner,
            githubRepositoryName: found.name,
        };
        if (await this.hasFile(organizationId, selection, found.defaultBranch))
            throw new ServiceException(
                `${found.fullName} already has ${DEFAULT_FILE_PATH} on ${found.defaultBranch}. Link ${environment.name} to it instead.`,
            );
        const { yaml, gaps } = await fileExportService.export(organizationId, environmentId);
        const newFile = `https://github.com/${found.fullName}/new/${found.defaultBranch}?filename=${DEFAULT_FILE_PATH}`;
        return this.open(organizationId, selection, {
            base: found.defaultBranch,
            path: DEFAULT_FILE_PATH,
            content: yaml,
            title: `Add fastploy.yaml for ${environment.name}`,
            body: [
                `Fastploy opened this pull request on behalf of ${author}: ${environment.name} as it runs today, written as fastploy.yaml. Secret values stay in Fastploy; the file names them under secrets.`,
                ...(gaps.length ? ["", "Left out:", ...gaps.map(({ app, reason }) => `- ${app}: ${reason}`)] : []),
                "",
                `After merging, link ${environment.name} to this file in Fastploy so it follows it.`,
            ].join("\n"),
            // ponytail: GitHub prefills the new file only while the URL stays short; longer exports paste by hand.
            editUrl: yaml.length < 6_000 ? `${newFile}&value=${encodeURIComponent(yaml)}` : newFile,
            editHint: `add ${DEFAULT_FILE_PATH} with the exported file`,
        });
    }

    private async propose(
        organizationId: string,
        stackId: string,
        members: Members,
        mode: "write" | "remove",
        author: string,
    ): Promise<FileProposal> {
        const stack = await fileStackService.getStack(organizationId, stackId);
        const selection = fileStackService.selection(stack);
        const branch = stack.gitBranch as string;
        const path = stack.sourcePath ?? DEFAULT_FILE_PATH;
        const file = await githubAppService.readRepositoryFile(organizationId, selection, branch, path);
        const patches = await this.patches(stack, file.content, members, mode);
        const content = patchFile(file.content, patches);
        const issue = parseFastployFile(content).issues[0];
        if (issue) throw new ServiceException(`fastploy.yaml would be invalid after this change: ${issue.message}`);
        if (content === file.content) throw new ServiceException("fastploy.yaml already says this.");
        const lines = patchLines(patches);
        return this.open(organizationId, selection, {
            base: branch,
            from: file.commitSha,
            path,
            content,
            blobSha: file.blobSha,
            title: proposalTitle(patches),
            body: [
                `Fastploy opened this pull request on behalf of ${author}, from changes made in ${stack.environment.name} in the Fastploy dashboard.`,
                "",
                ...lines.map((line) => `- ${line[0].toUpperCase()}${line.slice(1)}`),
            ].join("\n"),
            editUrl: `https://github.com/${selection.githubRepositoryOwner}/${selection.githubRepositoryName}/edit/${branch}/${path}`,
            editHint: lines.join("; "),
            planCheck: true,
        });
    }

    private async patches(
        stack: Stack & { environment: { name: string; slug: string } },
        text: string,
        members: Members,
        mode: "write" | "remove",
    ) {
        const shared = await this.sharedFile(stack);
        const target = (service: string) => ({ service, slug: stack.environment.slug, shared });
        if (mode === "remove")
            return members.flatMap(({ serviceName, fields }) => removePatches(text, target(serviceName), fields));
        const current = await fileStateService.current(
            stack.environmentId,
            stack.id,
            members.map(({ serviceName }) => serviceName),
        );
        return members.flatMap(({ serviceName, fields }): FilePatch[] => {
            const app = current.get(serviceName);
            const exported = app && exportService(app);
            if (!app || !exported)
                throw new ServiceException(`${serviceName} does not exist in ${stack.environment.name}.`);
            if ("reason" in exported)
                throw new ServiceException(`Fastploy can't write ${serviceName} to fastploy.yaml: ${exported.reason}`);
            return writePatches(text, target(serviceName), fields, exported.service, app.variables);
        });
    }

    private async sharedFile(stack: Stack) {
        const others = await dataAccess.client.stack.count({
            where: {
                id: { not: stack.id },
                configurationMode: "FILE",
                previewSourceStackId: null,
                githubRepositoryId: stack.githubRepositoryId,
                sourcePath: stack.sourcePath,
            },
        });
        return others > 0;
    }

    private async hasFile(organizationId: string, selection: GitHubRepositorySelection, branch: string) {
        return githubAppService.readRepositoryFile(organizationId, selection, branch, DEFAULT_FILE_PATH).then(
            () => true,
            (error: unknown) => {
                if (error instanceof GitHubRequestError && error.status === 404) return false;
                throw error;
            },
        );
    }

    /**
     * An installation without write access gets GitHub's editor instead; one that can commit but not open pull requests
     * gets the branch.
     */
    private async open(
        organizationId: string,
        selection: GitHubRepositorySelection,
        proposal: Proposal,
    ): Promise<FileProposal> {
        const { installation } = await githubAppService.assertRepositorySelection(organizationId, selection);
        const { githubRepositoryId: id, githubRepositoryOwner: owner, githubRepositoryName: name } = selection;
        const head = proposalBranch(proposal.title);
        // Promised only where the installation may post the check.
        const body =
            proposal.planCheck && canPostChecks(installation.permissions)
                ? `${proposal.body}\n\nThe Fastploy plan check on this pull request says what merging changes.`
                : proposal.body;
        const blocked = `Fastploy's GitHub App can't write to ${owner}/${name} until someone accepts its new permissions in GitHub.`;
        try {
            await githubAppAdapter.commitFile(installation.installationId, id, owner, name, {
                ...proposal,
                branch: head,
                message: proposal.title,
            });
        } catch (error) {
            if (!readOnly(error)) throw error;
            return {
                kind: "edit",
                url: proposal.editUrl,
                reason: `${blocked} Make the change in GitHub's editor: ${proposal.editHint}.`,
            };
        }
        try {
            const created = await githubAppAdapter.createPullRequest(installation.installationId, id, owner, name, {
                base: proposal.base,
                head,
                title: proposal.title,
                body,
            });
            return { kind: "pull-request", ...created };
        } catch (error) {
            if (!readOnly(error)) throw error;
            return {
                kind: "edit",
                url: `https://github.com/${owner}/${name}/compare/${proposal.base}...${head}?expand=1`,
                reason: `Fastploy committed the change to ${head} but can't open pull requests in ${owner}/${name} until someone accepts its new permissions in GitHub. Open one from that branch.`,
            };
        }
    }
}

const fileProposalService = new FileProposalService();
export default fileProposalService;
