export type UpstreamRelease = {
    tag: string;
    publishedAt: string;
    url: string;
    notes?: string;
};

type UpdateKind = "CURRENT" | "PATCH" | "MINOR" | "MAJOR";

/** A plain version, optionally prefixed with `v`, such as `v1.13.0`, `18.6` or `26.8.14.3`. */
export const PLAIN_VERSION = /^v?(\d+(?:\.\d+)+)$/;

const SECURITY = /\bCVE-\d{4}-\d{4,}\b|\bsecurity\b/i;

/** The numbers a version pattern captures, in order: `v1.37.1+build1`, its version and build captured, is 1, 37, 1, 1. */
export function versionNumbers(value: string, pattern: RegExp) {
    const match = value.match(pattern);
    if (!match) return undefined;
    return match
        .slice(1)
        .flatMap((group) => group?.split(/\D+/) ?? [])
        .filter(Boolean)
        .map(Number);
}

function compare(left: number[], right: number[]) {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const difference = (left[index] ?? 0) - (right[index] ?? 0);
        if (difference) return difference;
    }
    return 0;
}

/** The leading version of an image tag: `moby/buildkit:v0.33.0-rootless@sha256:…` is `v0.33.0`. */
export function imageVersion(image: string) {
    const tag = image.split("@")[0].split(":").at(-1) ?? "";
    return tag.match(/^v?\d+(?:\.\d+)*/)?.[0] ?? tag;
}

/**
 * A long-term support line pins a database for years while short-lived releases run ahead of it; capping at the line's
 * newest release keeps those from reading as updates.
 */
export function releasesUpTo(releases: UpstreamRelease[], ceiling: string, pattern: RegExp) {
    const limit = versionNumbers(ceiling, pattern);
    if (!limit) throw new Error(`The long-term support release ${ceiling} cannot be read.`);
    return releases.filter((release) => {
        const numbers = versionNumbers(release.tag, pattern);
        return numbers && compare(numbers, limit) <= 0;
    });
}

export function newestTag(tags: string[], pattern: RegExp) {
    return tags
        .flatMap((tag) => {
            const numbers = versionNumbers(tag, pattern);
            return numbers ? [{ tag, numbers }] : [];
        })
        .sort((left, right) => compare(right.numbers, left.numbers))[0]?.tag;
}

function updateKind(current: number[], newest: number[]): UpdateKind {
    if (newest[0] !== current[0]) return "MAJOR";
    if (newest[1] !== current[1]) return "MINOR";
    return "PATCH";
}

export function mentionsSecurity(release: UpstreamRelease) {
    return SECURITY.test(release.notes ?? "");
}

/** Tags the pattern does not match, such as BuildKit's `dockerfile/…`, are not releases of this dependency. */
export function compareWithUpstream(current: string, releases: UpstreamRelease[], pattern: RegExp) {
    const pinned = versionNumbers(current, pattern);
    if (!pinned) throw new Error(`The pinned version ${current} cannot be read.`);
    const newer = releases
        .flatMap((release) => {
            const numbers = versionNumbers(release.tag, pattern);
            return numbers && compare(numbers, pinned) > 0 ? [{ release, numbers }] : [];
        })
        .sort((left, right) => compare(right.numbers, left.numbers));
    const sameLine = newer.find(({ numbers }) => numbers[0] === pinned[0] && numbers[1] === pinned[1]);
    return {
        newer: newer.map(({ release }) => release),
        newestInLine: sameLine?.release,
        update: newer.length ? updateKind(pinned, newer[0].numbers) : ("CURRENT" as UpdateKind),
    };
}

export function agentPrompt(input: {
    name: string;
    current: string;
    pinnedIn: string;
    newer: UpstreamRelease[];
    newestInLine?: UpstreamRelease;
}) {
    const [newest] = input.newer;
    const line =
        input.newestInLine && input.newestInLine.tag !== newest.tag
            ? ` The newest release of the pinned line is ${input.newestInLine.tag}.`
            : "";
    return [
        `Update ${input.name} in Fastploy from ${input.current} to ${newest.tag}.${line}`,
        `It is pinned in ${input.pinnedIn}.`,
        "Read every release note below for breaking changes, required upgrade paths and security fixes, and say which release you recommend and why before changing anything.",
        "Rehearse the update on throwaway infrastructure when it changes what runs on Compute, then open a pull request.",
        "",
        ...input.newer.map(({ tag, publishedAt, url }) => {
            const published = publishedAt && ` (${publishedAt.slice(0, 10)})`;
            return `- ${tag}${published}: ${url}`;
        }),
    ].join("\n");
}
