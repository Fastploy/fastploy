import { dateFormat } from "@/shared/format/date";

const utc = dateFormat("UTC");

export type DrainLeft = {
    apps: string[];
    /** They stop, then move with their Volumes, rather than start elsewhere first. */
    keepingData: string[];
    stuck: { app: string; detail: string }[];
    volumes: number;
    volumesMoving: number;
    volumeRefusal?: string;
    cronJobs: number;
    /** Databases that run elsewhere, whose continuous Backups' stream still uploads what it holds here. */
    uploading: { app: string; until: Date }[];
};

export const drained = (left: DrainLeft) =>
    left.apps.length === 0 && left.volumes === 0 && left.cronJobs === 0 && left.uploading.length === 0;

const list = (names: string[]) =>
    names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function drainWords(left: DrainLeft): string {
    const [stuck] = left.stuck;
    const moving = left.apps.filter(
        (name) => !left.stuck.some(({ app }) => app === name) && !left.keepingData.includes(name),
    );
    return [
        stuck ? `${stuck.app} cannot move to another Server: ${stuck.detail}` : "",
        left.volumeRefusal ?? "",
        moving.length > 0
            ? `Starting ${list(moving)} on other Servers before ${moving.length === 1 ? "it stops" : "they stop"} here.`
            : "",
        left.volumesMoving > 0
            ? `Copying ${count(left.volumesMoving, "group of Volumes", "groups of Volumes")} to another Server.`
            : "",
        left.cronJobs > 0 ? `Moving ${count(left.cronJobs, "Cron job", "Cron jobs")} to another Server.` : "",
        uploadingWords(left.uploading),
    ]
        .filter(Boolean)
        .join(" ");
}

function uploadingWords(uploading: DrainLeft["uploading"]) {
    const last = uploading.toSorted((a, b) => a.until.getTime() - b.until.getTime()).at(-1);
    if (!last) return "";
    const apps = [...new Set(uploading.map(({ app }) => app))].sort();
    return `Uploading the last continuous Backups of ${list(apps)} from here, until ${utc.formatDateTime(last.until)}.`;
}

export function drainFailure(left: DrainLeft): string {
    const [stuck] = left.stuck;
    if (stuck) return `${stuck.app} could not move to another Server. ${stuck.detail}`.trim();
    if (left.volumeRefusal) return left.volumeRefusal;
    if (left.apps.length > 0)
        return `${list(left.apps)} did not become available on another Server within 10 minutes, so ${left.apps.length === 1 ? "it keeps" : "they keep"} running here.`;
    return "Cron jobs did not move off this Server within 10 minutes: no other Server can take them.";
}

type VolumeTarget = { id: string; name: string; roomBytes: number | null; refusal: string | null };

export function volumeTarget(options: {
    refusal: string | null;
    targets: VolumeTarget[];
}): { serverId: string } | { refusal: string } {
    if (options.refusal) return { refusal: options.refusal };
    const [best] = options.targets
        .filter(({ refusal }) => !refusal)
        .toSorted((a, b) => (b.roomBytes ?? 0) - (a.roomBytes ?? 0) || a.name.localeCompare(b.name));
    if (best) return { serverId: best.id };
    return { refusal: options.targets.find(({ refusal }) => refusal)?.refusal ?? "No other Server can take them." };
}

export function keptDataWords(apps: string[], serverName: string, reason: string) {
    const [verb, pronoun] = apps.length === 1 ? ["keeps its", "it"] : ["keep their", "they"];
    return `${list(apps)} ${verb} data on ${serverName}, and ${pronoun} cannot move now: ${reason}`;
}
