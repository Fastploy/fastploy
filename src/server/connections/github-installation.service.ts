import type { GitHubAppInstallation } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import githubAppAdapter, { GitHubRequestError } from "@/server/adapters/github-app.adapter";
import type { GitHubInstallationHealthModel } from "@/shared/model/github-app.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { liveChanges } from "../utils/live-changes.utils";

function installationView(
    record: GitHubAppInstallation,
    connectionStatus: GitHubInstallationHealthModel["connectionStatus"],
): GitHubInstallationHealthModel {
    const { id, installationId, accountLogin, accountType, repositorySelection, suspendedAt, removedAt } = record;
    return {
        id,
        installationId,
        accountLogin,
        accountType,
        repositorySelection,
        suspendedAt,
        removedAt,
        connectionStatus,
    };
}

function managementUrl(value?: string) {
    if (!value || !URL.canParse(value)) return undefined;
    const url = new URL(value);
    return url.origin === "https://github.com" && url.pathname.includes("/settings/installations/")
        ? url.href
        : undefined;
}

class GitHubInstallationService {
    async getSnapshot(organizationId: string): Promise<GitHubInstallationHealthModel[]> {
        const records = await this.readInstallations(organizationId);
        return records.map((record) => installationView(record, record.removedAt ? "removed" : "checking"));
    }

    async refresh(organizationId: string): Promise<GitHubInstallationHealthModel[]> {
        const records = await this.readInstallations(organizationId);
        return Promise.all(records.map((record) => this.check(record)));
    }

    private async readInstallations(organizationId: string) {
        return dataAccess.client.gitHubAppInstallation.findMany({
            where: { organizationId },
            orderBy: { accountLogin: "asc" },
        });
    }

    private async check(record: GitHubAppInstallation): Promise<GitHubInstallationHealthModel> {
        if (record.removedAt) return installationView(record, "removed");
        let remote: Awaited<ReturnType<typeof githubAppAdapter.getInstallation>>;
        try {
            remote = await githubAppAdapter.getInstallation(record.installationId);
        } catch (error) {
            if (!(error instanceof GitHubRequestError) || error.status !== 404)
                return installationView(record, "unverified");
            await this.markRemoved(record.installationId);
            return installationView({ ...record, removedAt: new Date() }, "removed");
        }
        const data = {
            accountLogin: remote.account.login,
            accountType: remote.account.type,
            repositorySelection: remote.repository_selection,
            permissions: remote.permissions,
            suspendedAt: remote.suspended_at ? new Date(remote.suspended_at) : null,
        };
        try {
            const result = await dataAccess.client.gitHubAppInstallation.updateMany({
                where: {
                    id: record.id,
                    organizationId: record.organizationId,
                    updatedAt: record.updatedAt,
                    removedAt: null,
                },
                data,
            });
            if (result.count === 0) return installationView(record, "unverified");
            return {
                ...installationView({ ...record, ...data }, data.suspendedAt ? "suspended" : "connected"),
                managementUrl: managementUrl(remote.html_url),
            };
        } finally {
            liveChanges.publish({ topic: "organization", id: record.organizationId, kind: "connections" });
        }
    }

    async markRemoved(installationId: string) {
        const record = await dataAccess.client.gitHubAppInstallation.findUnique({ where: { installationId } });
        if (!record) return;
        try {
            await dataAccess.client.gitHubAppInstallation.updateMany({
                where: { id: record.id, removedAt: null },
                data: { removedAt: new Date() },
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: record.organizationId, kind: "connections" });
        }
    }

    async remove(organizationId: string, id: string) {
        const record = await dataAccess.client.gitHubAppInstallation.findFirst({
            where: { id, organizationId },
            include: { _count: { select: { apps: true, stacks: true } } },
        });
        if (!record) throw new ServiceException("GitHub connection not found.");
        if (record._count.apps || record._count.stacks)
            throw new ServiceException(
                "Change the GitHub source on Apps and Stacks using this connection before removing it.",
            );
        try {
            const result = await dataAccess.client.gitHubAppInstallation.deleteMany({
                where: { id, organizationId, apps: { none: {} }, stacks: { none: {} } },
            });
            if (result.count !== 1) throw new ServiceException("Connection changed. Refresh and try again.");
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "connections" });
        }
    }
}

export default new GitHubInstallationService();
