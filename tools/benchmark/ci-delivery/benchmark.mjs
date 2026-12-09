// How long a change takes from pull request to production, read from GitHub Actions history: CI until green, how
// often CI needs a rerun to get there, the release, and the whole lead time. See tools/benchmark/README.md.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { percentile } from "../lib.mjs";

export const title = "CI and delivery: from pull request to production";

export const goals = [
    { metric: "ciMinutes", label: "CI until green, median (server changes)", target: 11, unit: "min" },
    { metric: "ciP90Minutes", label: "CI until green, 90th percentile", target: 14, unit: "min" },
    { metric: "rerunRate", label: "Green runs that needed a rerun", target: 0.05, unit: "share" },
    { metric: "releaseMinutes", label: "Release, merge to deployed, median", target: 7, unit: "min" },
    { metric: "leadMinutes", label: "Pull request opened to production, median", target: 25, unit: "min" },
];

const DAY = 24 * 3600 * 1000;
const minutes = (from, to) => (Date.parse(to) - Date.parse(from)) / 60_000;
const median = (values) => percentile(values, 0.5);

/** A run that ran the integration specs: the slow path every server change takes. */
const ranIntegration = (run) => run.jobs.some((job) => job.name === "integration" && job.conclusion === "success");

function jobMedians(runs) {
    const durations = new Map();
    for (const job of runs.flatMap((run) => run.jobs)) {
        if (job.conclusion !== "success" || !job.startedAt) continue;
        durations.set(job.name, [...(durations.get(job.name) ?? []), minutes(job.startedAt, job.completedAt)]);
    }
    return [...durations]
        .map(([name, values]) => ({ name, minutes: median(values) }))
        .sort((a, b) => b.minutes - a.minutes);
}

/** The first deployment that finished after a pull request merged, which is the one that shipped it. */
function shippedAt(mergedAt, releases) {
    const after = releases.filter((release) => release.shippedAt > mergedAt).map((release) => release.shippedAt);
    return after.sort()[0];
}

/**
 * ciRuns: green CI runs of code changes, each with its latest attempt's jobs. releases: Release runs that deployed.
 * pulls: merged pull requests that were not release pull requests.
 */
export function summarize({ ciRuns, releases, pulls }) {
    const full = ciRuns.filter(ranIntegration);
    const toGreen = full.map((run) => minutes(run.createdAt, run.updatedAt));
    const leads = pulls
        .map(
            (pull) => shippedAt(pull.mergedAt, releases) && minutes(pull.createdAt, shippedAt(pull.mergedAt, releases)),
        )
        .filter((lead) => typeof lead === "number");
    const metrics = {
        ciMinutes: median(toGreen),
        ciP90Minutes: percentile(toGreen, 0.9),
        rerunRate: ciRuns.length ? ciRuns.filter((run) => run.attempt > 1).length / ciRuns.length : null,
        releaseMinutes: median(releases.map((release) => minutes(release.createdAt, release.shippedAt))),
        leadMinutes: median(leads),
    };
    const details = [
        `Samples: ${ciRuns.length} green CI runs (${full.length} with integration specs), ${releases.length} releases, ${leads.length} pull requests shipped.`,
        "Median job time in green runs, slowest first:",
        ...jobMedians(full).map(({ name, minutes: value }) => `  ${value.toFixed(1).padStart(5)} min  ${name}`),
    ];
    return { metrics, details };
}

const run = promisify(execFile);

/** Each item a gh api jq filter emits, one JSON value per line. */
async function api(endpoint, jq) {
    const { stdout } = await run("gh", ["api", "--paginate", endpoint, "--jq", jq], { maxBuffer: 64 * 1024 * 1024 });
    return stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
}

const RUN = "{id, branch: .head_branch, event, attempt: .run_attempt, createdAt: .created_at, updatedAt: .updated_at}";
const JOB = "{name, conclusion, startedAt: .started_at, completedAt: .completed_at}";

async function withJobs(runs) {
    const result = [];
    // A few at a time, so a long history stays well inside GitHub's rate limit.
    for (let index = 0; index < runs.length; index += 8) {
        const batch = runs.slice(index, index + 8);
        const jobs = await Promise.all(
            batch.map((item) => api(`repos/{owner}/{repo}/actions/runs/${item.id}/jobs`, `.jobs[] | ${JOB}`)),
        );
        result.push(...batch.map((item, position) => ({ ...item, jobs: jobs[position] })));
    }
    return result;
}

/** Options: since (a date, default seven days ago) and branch (only that branch's CI runs and pull request). */
export async function measure({ since = new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10), branch } = {}) {
    const runs = (endpoint) =>
        api(
            `repos/{owner}/{repo}/actions/workflows/${endpoint}/runs?status=success&created=>=${since}&per_page=100`,
            `.workflow_runs[] | ${RUN}`,
        );
    const ci = (await runs("tests.yml")).filter(
        (item) =>
            ["pull_request", "workflow_dispatch"].includes(item.event) &&
            !item.branch.startsWith("release-please--") &&
            (!branch || item.branch === branch),
    );
    const releaseRuns = await withJobs(await runs("build-release.yml"));
    const releases = releaseRuns.flatMap((item) => {
        const ship = item.jobs.find((job) => job.name === "ship" && job.conclusion === "success");
        return ship ? [{ createdAt: item.createdAt, shippedAt: ship.completedAt }] : [];
    });
    const pulls = (
        await api(
            "repos/{owner}/{repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100",
            ".[] | select(.merged_at != null) | {branch: .head.ref, createdAt: .created_at, mergedAt: .merged_at}",
        )
    ).filter(
        (pull) =>
            pull.mergedAt >= since &&
            !pull.branch.startsWith("release-please--") &&
            (!branch || pull.branch === branch),
    );
    return summarize({ ciRuns: await withJobs(ci), releases, pulls });
}
