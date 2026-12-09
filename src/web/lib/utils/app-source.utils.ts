import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import { shortTag } from "@/shared/utils/image-reference.utils";
/** A container image as people read it: the name and tag, without a pinned `@sha256:` digest. */
export function imageReferenceLabel(reference: string) {
    const digestStart = reference.lastIndexOf("@sha256:");
    return digestStart < 0 ? reference : reference.slice(0, digestStart);
}

/**
 * An image in a few characters, for headers and lists: its last path segment with a hash in its tag cut to seven
 * characters, so `ghcr.io/acme/web:main-be5b342…` reads `web:main-be5b342`. The full reference goes in a tooltip.
 */
export function shortImageLabel(reference: string) {
    const name = imageReferenceLabel(reference).split("/").at(-1) ?? reference;
    const tagStart = name.indexOf(":");
    if (tagStart < 0) return name;
    return name.slice(0, tagStart + 1) + shortTag(name.slice(tagStart + 1));
}

const SOURCE_LABELS: Record<string, string> = {
    GITHUB: "GitHub",
    GIT: "Git HTTPS",
    GIT_SSH: "Git SSH",
    CONTAINER: "Container image",
};

/** What an App is, in words: its database engine, or where its code comes from. */
export function appKindLabel(app: Pick<AppExtendedModel, "appType" | "sourceType">): string {
    if (app.appType !== "APP") return databaseEngineLabel(app.appType);
    return SOURCE_LABELS[app.sourceType] ?? "App";
}
