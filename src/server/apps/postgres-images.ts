import { createHash } from "node:crypto";
import { ServiceException } from "@/shared/model/service.exception.model";
import { isPostgresMajor, type PostgresMajor, postgresVersion } from "@/shared/postgres/postgres-catalog";
import { COMPUTE_REGISTRY, COMPUTE_REGISTRY_SHARED, resolveImageReference } from "@/shared/utils/registry-host.utils";

/**
 * Every image by digest, as the release workflow writes them into images.env. Servers pull each Compute's copy over
 * `wg0`; ghcr.io is only the copy's source.
 */
const ENTRY = /^(\d+)(?:\/([a-z0-9][a-z0-9_-]{0,62}))?=([^\s,@]+@sha256:[a-f0-9]{64})$/;

export function parsePostgresImages(value: string): Map<string, string> {
    const images = new Map<string, string>();
    for (const entry of value.split(",").map((item) => item.trim())) {
        const match = ENTRY.exec(entry);
        if (!match)
            throw new Error(`"${entry}" is not <major>=<image@sha256:…> or <major>/<extension>=<image@sha256:…>.`);
        const [, major, extension, image] = match;
        images.set(extension ? `${major}/${extension}` : major, image);
    }
    return images;
}

export const POSTGRES_REGISTRY_REPOSITORY = `${COMPUTE_REGISTRY_SHARED}/postgres`;

function configuredImages(): Map<string, string> {
    const value = process.env.FP_POSTGRES_IMAGES?.trim();
    if (!value)
        throw new ServiceException("PostgreSQL images are not configured. The operator must set FP_POSTGRES_IMAGES.");
    return parsePostgresImages(value);
}

function imageOf(key: string): string {
    const image = configuredImages().get(key);
    if (!image) throw new ServiceException(`This release has no PostgreSQL image ${key}. The operator must add it.`);
    return image;
}

const baseRepository = (major: PostgresMajor) => (imageOf(String(major)).split("@")[0] ?? "").replace(/:[^/:]+$/, "");

/** The digest decides what runs, and backups read the version from the tag. */
export function postgresBaseImage(major: number): string {
    if (!isPostgresMajor(major)) throw new ServiceException(`Fastploy does not run PostgreSQL ${major}.`);
    const digest = imageOf(String(major)).split("@")[1];
    return `${baseRepository(major)}:${postgresVersion(major)}@${digest}`;
}

export function postgresExtensionImage(major: PostgresMajor, extension: string): string {
    return imageOf(`${major}/${extension}`);
}

export function postgresImages(): string[] {
    return [...new Set(configuredImages().values())].toSorted();
}

export function postgresImagesRevision(): string {
    return createHash("sha256").update(postgresImages().join(",")).digest("hex");
}

/** The digest decides what runs, so the copy runs exactly the image the release built. */
export function postgresRegistryCopy(image: string): string {
    const [name = "", digest] = image.split("@");
    if (!digest) throw new ServiceException(`${image} is not pinned to a digest.`);
    const tagged = name.lastIndexOf(":") > name.lastIndexOf("/");
    const tag = tagged ? `:${resolveImageReference(name).tag}` : "";
    return `${COMPUTE_REGISTRY}/${POSTGRES_REGISTRY_REPOSITORY}${tag}@${digest}`;
}

/** Where a copy a runtime spec names came from. */
export function postgresCopySource(copy: string, major: PostgresMajor): string {
    return copy.replace(`${COMPUTE_REGISTRY}/${POSTGRES_REGISTRY_REPOSITORY}`, baseRepository(major));
}

export function isManagedPostgresImage(image: string | null | undefined): boolean {
    return Boolean(image && /^ghcr\.io\/fastploy\/postgres:[\d.]+@sha256:[a-f0-9]{64}$/.test(image));
}
