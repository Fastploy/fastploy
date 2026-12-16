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
        const tag = app.containerImageSource?.split(":")[1]?.split("@")[0];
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
