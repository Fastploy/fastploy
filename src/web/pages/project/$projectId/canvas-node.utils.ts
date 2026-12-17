import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import { isGitSource } from "@/shared/utils/git-source.utils";
import { imageReferenceLabel } from "@/web/lib/utils/app-source.utils";

/** Where people reach an App: each domain, with its path when it serves only part of the host. */
export function domainNames(app: Pick<AppExtendedModel, "domains">): string[] {
    return app.domains.map(({ hostname, pathPrefix }) =>
        !pathPrefix || pathPrefix === "/" ? hostname : `${hostname}${pathPrefix}`,
    );
}

/** A repository as GitHub names it, `owner/name`, from the App's GitHub fields or its URL. */
function repositoryName(app: Pick<AppExtendedModel, "githubRepositoryOwner" | "githubRepositoryName" | "gitUrl">) {
    if (app.githubRepositoryOwner && app.githubRepositoryName)
        return `${app.githubRepositoryOwner}/${app.githubRepositoryName}`;
    const path = app.gitUrl
        ?.replace(/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?[^/:]+[/:]/, "")
        .replace(/\.git\/?$/, "")
        .replace(/\/$/, "");
    return path || undefined;
}

type AppSource = { kind: "github" | "git" | "image" | "database"; text: string; title?: string; mono: boolean };

/**
 * Where an App comes from, in one line: its repository and branch, its image, or, for a database, its engine and the
 * version its image pins. An App without a source yet says so.
 */
export function appSource(app: AppExtendedModel): AppSource {
    if (app.appType !== "APP") {
        const tag = databaseVersion(app);
        const engine = databaseEngineLabel(app.appType);
        return { kind: "database", text: tag ? `${engine} ${tag}` : engine, mono: false };
    }
    if (isGitSource(app.sourceType)) {
        const repository = repositoryName(app);
        if (!repository) return { kind: "git", text: "No repository yet", mono: false };
        const text = app.gitBranch ? `${repository} · ${app.gitBranch}` : repository;
        return { kind: app.sourceType === "GITHUB" ? "github" : "git", text, mono: false };
    }
    const image = app.containerImageSource?.trim();
    if (!image) return { kind: "image", text: "No image yet", mono: false };
    return { kind: "image", text: imageReferenceLabel(image), title: image, mono: true };
}

/** What sits beside the name above a card: a database's engine when its name doesn't already say it. */
export function nodeKind(app: Pick<AppExtendedModel, "appType" | "name">) {
    if (app.appType === "APP") return undefined;
    const engine = databaseEngineLabel(app.appType);
    return app.name === engine ? undefined : engine;
}

/** A Volume as a card names it: the Stack's name for it, else where it is mounted. */
export function volumeLabel(volume: { stackVolumeName?: string | null; containerMountPath: string }) {
    return volume.stackVolumeName || volume.containerMountPath;
}

/** The version a database's image pins, such as "17" or "18.1"; undefined for an untagged image. */
export function databaseVersion(app: Pick<AppExtendedModel, "containerImageSource">) {
    return app.containerImageSource?.split(":")[1]?.split("@")[0] || undefined;
}

/** The engines that keep their data in memory, whose card measures memory instead of disk. */
const IN_MEMORY = new Set(["REDIS"]);

export const measuresMemory = (app: Pick<AppExtendedModel, "appType">) => IN_MEMORY.has(app.appType);

type VolumeFill = { appId: string; usedBytes: number; capacityBytes: number; isBaseVolume: boolean };

/** How full a database's own Volumes are together, from the Compute's last report; undefined before one. */
export function diskFill(appId: string, volumes: VolumeFill[] | undefined) {
    const own = volumes?.filter((volume) => volume.appId === appId && volume.isBaseVolume) ?? [];
    if (own.length === 0) return undefined;
    return {
        used: own.reduce((sum, { usedBytes }) => sum + usedBytes, 0),
        capacity: own.reduce((sum, { capacityBytes }) => sum + capacityBytes, 0),
    };
}

/** The schedule whose Backup finished last, else any schedule when none has finished one yet. */
export function latestBackup<T extends { lastBackupAt: Date | null }>(backups: T[]): T | undefined {
    return backups.reduce<T | undefined>((latest, backup) => {
        if (!latest) return backup;
        if (!backup.lastBackupAt) return latest;
        return !latest.lastBackupAt || backup.lastBackupAt > latest.lastBackupAt ? backup : latest;
    }, undefined);
}
