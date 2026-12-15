import { ServiceException } from "../model/service.exception.model";
import { registryHostForImage } from "./registry-host.utils";

// Docker's reference grammar: https://github.com/distribution/reference/blob/main/reference.go
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[a-fA-F0-9]{32,}$/;
const PATH = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;
const HOST = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*)(?::\d+)?$/;

/** An image reference in parts: `ghcr.io/acme/web:v1.2@sha256:…` has all three. */
type ImageReference = { repository: string; tag?: string; digest?: string };

/** The host part of a repository, when it names one: a dot, a port or localhost before the first slash. */
function hostOf(repository: string) {
    const first = repository.split("/")[0];
    return repository.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")
        ? first
        : undefined;
}

function validRepository(repository: string) {
    const host = hostOf(repository);
    return host ? HOST.test(host) && PATH.test(repository.slice(host.length + 1)) : PATH.test(repository);
}

/** A reference split into repository, tag and digest, or undefined when Docker would refuse it. */
export function parseImageReference(reference: string): ImageReference | undefined {
    const [name, digest, ...rest] = reference.trim().split("@");
    if (rest.length || (digest !== undefined && !DIGEST.test(digest))) return undefined;
    // A colon before the last slash belongs to the registry's port, not a tag.
    const tagStart = name.lastIndexOf(":");
    const tagged = tagStart > name.lastIndexOf("/");
    const repository = tagged ? name.slice(0, tagStart) : name;
    const tag = tagged ? name.slice(tagStart + 1) : undefined;
    if ((tag !== undefined && !TAG.test(tag)) || !validRepository(repository)) return undefined;
    return { repository, ...(tag !== undefined && { tag }), ...(digest !== undefined && { digest }) };
}

/** What an App made from an image, and a Project made for it, are named: `web` for `ghcr.io/acme/web:1.2`. */
export function imageName(image: string) {
    const last = image.split("/").pop() ?? image;
    return last.split(/[:@]/)[0] || "App";
}

/**
 * Whether typed text reads as an image rather than a search: a valid reference that names a tag, a digest or
 * a registry, such as `nginx:alpine` or `ghcr.io/acme/web`. `redis` and `acme/web` stay searches.
 */
export function looksLikeImageReference(text: string) {
    const reference = parseImageReference(text);
    return !!reference && (!!reference.tag || !!reference.digest || !!hostOf(reference.repository));
}

/** A repository as the registry sees it: `nginx` and `docker.io/library/nginx` are one. */
function canonicalRepository(repository: string) {
    const host = hostOf(repository);
    const path = host ? repository.slice(host.length + 1) : repository;
    const registry = registryHostForImage(repository);
    return registry === "docker.io" && !path.includes("/") ? `docker.io/library/${path}` : `${registry}/${path}`;
}

/**
 * An image as containerd names it, with its registry and repository in full: `mysql:9.7@sha256:…` is
 * `docker.io/library/mysql:9.7@sha256:…`. A Server's containerd pulls only such names. A reference Docker would
 * refuse stays as it is.
 */
export function canonicalImage(image: string) {
    const reference = parseImageReference(image);
    if (!reference) return image;
    const tag = reference.tag === undefined ? "" : `:${reference.tag}`;
    const digest = reference.digest === undefined ? "" : `@${reference.digest}`;
    return `${canonicalRepository(reference.repository)}${tag}${digest}`;
}

/**
 * The reference to deploy: `image`'s repository at the tag or digest `wanted` names. `wanted` is a tag
 * (`abc123`), a digest (`@sha256:…`), or a whole reference of the same repository. Another repository is
 * refused, so whoever may only deploy can never run an image of their own.
 */
export function withImageOverride(image: string, wanted: string): string {
    const base = parseImageReference(image);
    if (!base) throw new ServiceException(`${image} is not an image reference.`);
    const value = wanted.trim();
    if (TAG.test(value)) return `${base.repository}:${value}`;
    if (value.startsWith("@") && DIGEST.test(value.slice(1))) return `${base.repository}${value}`;
    const reference = parseImageReference(value);
    if (!reference)
        throw new ServiceException(
            `${value} is not an image tag, digest or reference. Give a tag such as v1.2.3, a digest such as @sha256:…, or ${base.repository}:v1.2.3.`,
        );
    if (canonicalRepository(reference.repository) !== canonicalRepository(base.repository))
        throw new ServiceException(
            `${value} is another repository than ${base.repository}. Only its tag or digest can change here.`,
        );
    const tag = reference.tag === undefined ? "" : `:${reference.tag}`;
    return `${base.repository}${tag}${reference.digest === undefined ? "" : `@${reference.digest}`}`;
}

/** A digest as people compare them: its first 12 hex digits. */
export const shortDigest = (digest: string) => digest.replace(/^sha256:/, "").slice(0, 12);

/** A full commit SHA (40 hex) or SHA-256 (64 hex) inside a tag, standing alone or after a prefix such as `main-`. */
const TAG_HASH = /(?<![0-9a-f])([0-9a-f]{7})(?:[0-9a-f]{57}|[0-9a-f]{33})(?![0-9a-f])/g;

/** A tag as people compare them: a full hash in it cut to seven characters, so `main-be5b342…` reads `main-be5b342`. */
export function shortTag(tag: string) {
    return tag.replace(TAG_HASH, "$1");
}

/**
 * What an image Deployment ran, in short, as every Deployment list shows it: the tag with a full hash in it cut
 * short, and the short digest it ran when known (`imageDigest`, else the one the reference pins). `latest` when
 * it names neither.
 */
export function imageDeploymentSource(image: string, imageDigest?: string | null) {
    const reference = parseImageReference(image);
    const digest = imageDigest ?? reference?.digest;
    return {
        tag: reference?.tag === undefined ? (digest ? undefined : "latest") : shortTag(reference.tag),
        digest: digest ? shortDigest(digest) : undefined,
    };
}

export function sameImageRepository(a: string, b: string) {
    const [first, second] = [parseImageReference(a), parseImageReference(b)];
    return !!first && !!second && canonicalRepository(first.repository) === canonicalRepository(second.repository);
}
