#!/usr/bin/env node
/**
 * The traffic drill's verdict (tools/drills/dr-traffic.sh): reads the load generator's summary and the deploys' lines,
 * prints the result as JSON, and exits 1 when a request failed, a WebSocket broke while open, a deploy did not apply,
 * or a WebSocket on a drained Replica closed before the drain time passed.
 *
 *   node tools/drills/dr-traffic-check.mjs LOAD_JSON DEPLOYS_JSONL
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The drain time every rolling Replica gets (DRAIN_SECONDS in runtime-spec.utils.ts). */
const DRAIN_SECONDS = 5;
/**
 * The proxy starts its drain window when it applies the document, a moment before the control plane records the
 * acknowledgement and starts the Replica's drain time (`drainingAt`), so a close may come up to this much earlier.
 */
const ACK_SLACK_SECONDS = 1;
/** A WebSocket echoes every second: one that answered within this long of its close served until then. */
const ECHO_SECONDS = 2.5;

const seconds = (from, to) => (new Date(to).getTime() - new Date(from).getTime()) / 1000;

/** The verdict over the load's summary and the deploys. */
export function verdict(load, deploys) {
    const drainingAt = new Map(deploys.flatMap((deploy) => Object.entries(deploy.drained ?? {})));
    const closes = (load.webSockets.closed ?? []).map((close) => {
        const replica = close.replica.replace(/^Request served by /, "").trim();
        const started = drainingAt.get(replica);
        return {
            replica,
            afterDrainSeconds: started ? seconds(started, close.closedAt) : null,
            echoedSecondsBefore: seconds(close.lastEchoAt, close.closedAt),
            closeStatus: close.closeStatus,
        };
    });
    const early = closes.filter(
        ({ afterDrainSeconds }) => afterDrainSeconds !== null && afterDrainSeconds < DRAIN_SECONDS - ACK_SLACK_SECONDS,
    );
    const unserved = closes.filter(({ echoedSecondsBefore }) => echoedSecondsBefore > ECHO_SECONDS);
    const failedDeploys = deploys.filter(({ status }) => status !== "APPLIED");
    const afterDrain = closes.map(({ afterDrainSeconds }) => afterDrainSeconds).filter((value) => value !== null);
    const problems = [
        ...(load.failures > 0 ? [`${load.failures} requests failed`] : []),
        ...(load.webSockets.failed > 0 ? [`${load.webSockets.failed} WebSockets broke while open`] : []),
        ...(failedDeploys.length > 0 ? [`${failedDeploys.length} deploys did not apply`] : []),
        ...(early.length > 0 ? [`${early.length} WebSockets closed before the drain time passed`] : []),
        ...(unserved.length > 0 ? [`${unserved.length} WebSockets stopped echoing before their close`] : []),
    ];
    return {
        ok: problems.length === 0,
        problems,
        requests: load.requests,
        failures: load.failures,
        reasons: load.reasons,
        seconds: Math.round(load.seconds),
        p50Ms: load.p50Ms,
        p99Ms: load.p99Ms,
        maxMs: load.maxMs,
        deploys: deploys.length,
        deploySeconds: deploys.map(({ seconds: took }) => took),
        webSockets: {
            opened: load.webSockets.opened,
            closedByDrain: closes.length,
            failed: load.webSockets.failed,
            closedAfterDrainSeconds: afterDrain.length
                ? { min: Math.min(...afterDrain), max: Math.max(...afterDrain) }
                : null,
        },
    };
}

// Compared as real paths: under /tmp on macOS the script is reached through a link.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [loadFile, deploysFile] = process.argv.slice(2);
    const load = JSON.parse(readFileSync(loadFile, "utf8"));
    const deploys = readFileSync(deploysFile, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line));
    const result = verdict(load, deploys);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
}
