import * as z from "zod";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import dataAccess from "../adapters/db.client";
import platformOperatorService from "./platform-operator.service";
import { type UpstreamDependency, type UpstreamSource, upstreamDependencies } from "./upstream-dependencies";
import {
    compareWithUpstream,
    mentionsSecurity,
    newestTag,
    releasesUpTo,
    type UpstreamRelease,
} from "./upstream-release.utils";

/** Upstream is asked again after six hours, or at once with Check now. GitHub allows 60 anonymous calls an hour. */
const CHECK_MS = 6 * 60 * 60 * 1000;
/** Kept as a Parameter so every process shares it. */
const CHECK_PARAMETER = "upstreamCheck:";
const TIMEOUT_MS = 15_000;
/** The newer releases kept, newest first, with their notes cut to a length that keeps the kept check small. */
const KEPT_RELEASES = 20;
const NOTES_LENGTH = 40_000;

const githubReleasesSchema = z.array(
    z.object({
        tag_name: z.string(),
        html_url: z.string(),
        published_at: z.string().nullable(),
        body: z.string().nullable(),
        draft: z.boolean(),
        prerelease: z.boolean(),
    }),
);

const githubTagsSchema = z.array(z.object({ name: z.string() }));

const dockerTagSchema = z.object({
    name: z.string(),
    tag_last_pushed: z.string().nullable().optional(),
    digest: z.string().nullable().optional(),
});
const dockerTagsSchema = z.object({ results: z.array(dockerTagSchema) });

async function read(url: string, headers: Record<string, string> = {}) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status === 403 || response.status === 429)
        throw new Error("Upstream limits how often it is asked. Check again later.");
    if (!response.ok) throw new Error(`Upstream answered ${response.status}.`);
    return response.json();
}

const readGithub = (repository: string, list: "releases" | "tags") =>
    read(`https://api.github.com/repos/${repository}/${list}?per_page=50`, {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    });

async function githubTags(repository: string): Promise<UpstreamRelease[]> {
    return githubTagsSchema.parse(await readGithub(repository, "tags")).map(({ name }) => ({
        tag: name,
        publishedAt: "",
        url: `https://github.com/${repository}/releases/tag/${name}`,
    }));
}

async function githubReleases(repository: string): Promise<UpstreamRelease[]> {
    const releases = githubReleasesSchema.parse(await readGithub(repository, "releases"));
    return releases
        .filter(({ draft, prerelease }) => !draft && !prerelease)
        .map((release) => ({
            tag: release.tag_name,
            publishedAt: release.published_at ?? "",
            url: release.html_url,
            notes: (release.body ?? "").slice(0, NOTES_LENGTH),
        }));
}

async function dockerTags(source: Extract<UpstreamSource, { kind: "docker" }>, pattern: RegExp) {
    const [namespace, name] = source.repository.split("/");
    const tags = `https://hub.docker.com/v2/namespaces/${namespace}/repositories/${name}/tags`;
    const { results } = dockerTagsSchema.parse(await read(`${tags}?page_size=100&ordering=last_updated`));
    const sameImage = (digest: string | null | undefined) =>
        results.filter((tag) => digest && tag.digest === digest).map((tag) => tag.name);
    // A release is also tagged by its line, 9.7.2 as 9.7 and 9; only the release itself is listed.
    const releases: UpstreamRelease[] = results
        .filter((tag) => !tag.digest || newestTag(sameImage(tag.digest), pattern) === tag.name)
        .map((tag) => ({ tag: tag.name, publishedAt: tag.tag_last_pushed ?? "", url: source.notesUrl(tag.name) }));
    if (!source.lts) return releases;
    // The `lts` tag points at the newest release of the long-term support line; its version tags share its digest.
    const { digest } = dockerTagSchema.parse(await read(`${tags}/lts`));
    const lts = newestTag(sameImage(digest), pattern);
    if (!lts) throw new Error("Upstream's lts tag names no release.");
    return releasesUpTo(releases, lts, pattern);
}

function releasesPage(source: UpstreamSource) {
    if (source.kind === "github") return `https://github.com/${source.repository}/${source.tags ? "tags" : "releases"}`;
    const [namespace, name] = source.repository.split("/");
    return namespace === "library"
        ? `https://hub.docker.com/_/${name}/tags`
        : `https://hub.docker.com/r/${source.repository}/tags`;
}

type UpstreamCheck = Awaited<ReturnType<typeof askUpstream>>;

function upstreamReleases({ source, pattern }: UpstreamDependency) {
    if (source.kind === "docker") return dockerTags(source, pattern);
    return source.tags ? githubTags(source.repository) : githubReleases(source.repository);
}

async function askUpstream(dependency: UpstreamDependency, current: string) {
    const releases = await upstreamReleases(dependency);
    // An empty list is a project that publishes elsewhere, never proof that the pin is the newest.
    if (!releases.length) throw new Error("Upstream lists no releases.");
    const { newer, newestInLine, update } = compareWithUpstream(current, releases, dependency.pattern);
    return {
        checkedAt: new Date().toISOString(),
        update,
        newestInLine,
        newer: newer.slice(0, KEPT_RELEASES).map((release) => ({ ...release, security: mentionsSecurity(release) })),
    };
}

/** Kept for six hours. */
async function checkUpstream(dependency: UpstreamDependency, current: string): Promise<UpstreamCheck> {
    const name = `${CHECK_PARAMETER}${dependency.id}`;
    const kept = await dataAccess.client.parameter.findUnique({ where: { name } });
    if (kept) {
        const { pin, check } = JSON.parse(kept.value) as { pin: string; check: UpstreamCheck };
        if (pin === current && Date.now() - Date.parse(check.checkedAt) < CHECK_MS) return check;
    }
    const check = await askUpstream(dependency, current);
    const value = JSON.stringify({ pin: current, check });
    await dataAccess.client.parameter.upsert({ where: { name }, create: { name, value }, update: { value } });
    return check;
}

class UpstreamReleaseService {
    async getOverview(session: PlatformSession) {
        await platformOperatorService.requireReaderAccess(session);
        return Promise.all(upstreamDependencies.map((dependency) => this.describe(dependency)));
    }

    async checkNow(session: PlatformSession) {
        await platformOperatorService.requireReaderAccess(session);
        await dataAccess.client.parameter.deleteMany({ where: { name: { startsWith: CHECK_PARAMETER } } });
    }

    private async describe(dependency: UpstreamDependency) {
        const current = await dependency.current();
        const described = {
            id: dependency.id,
            name: dependency.name,
            group: dependency.group,
            purpose: dependency.purpose,
            pinnedIn: dependency.pinnedIn,
            releasesPage: releasesPage(dependency.source),
            current,
        };
        try {
            return { ...described, ...(await checkUpstream(dependency, current)) };
        } catch (error) {
            return { ...described, error: error instanceof Error ? error.message : String(error) };
        }
    }
}

const upstreamReleaseService = new UpstreamReleaseService();
export default upstreamReleaseService;
