import type { Prisma } from "@prisma/client";
import { formatBytes } from "@/shared/format/number";
import { refusedForRoom } from "./volume.utils";

export type MovePhase =
    "SCHEDULED" | "COPYING" | "STOPPING" | "FINISHING" | "MOVED" | "ADOPTED" | "FAILED" | "CANCELLED";

/** The phases in which a move holds its Volumes. */
export const OPEN_MOVE = ["COPYING", "STOPPING", "FINISHING"] satisfies MovePhase[];
/** Those in which its Apps are stopped, for an adopted one until they started again. */
export const STOPPED_MOVE = ["STOPPING", "FINISHING", "ADOPTED"] satisfies MovePhase[];

/** Every move of these Volumes that waits for its time or is under way. */
export const unendedMovesOf = (volumeIds: string[]) =>
    ({
        phase: { in: [...OPEN_MOVE, "SCHEDULED"] },
        OR: [{ volumeId: { in: volumeIds } }, { copies: { some: { volumeId: { in: volumeIds } } } }],
    }) satisfies Prisma.VolumeMoveWhereInput;

/** The longest stop grace period, and more. */
export const STOP_TIMEOUT_MS = 5 * 60_000;
/** As the Agents bound them, plus the time their results take to come back. */
export const COPY_TIMEOUT_MS = 24 * 3_600_000 + 15 * 60_000;
/** Its Apps wait for the last copy, so one that hangs gives up and they start where they were. */
export const FINISH_TIMEOUT_MS = 30 * 60_000;
/** One that breaks off, as with an Agent's restart, costs its Apps nothing. */
const COPY_ATTEMPTS = 3;
/** How long a move whose time came waits for a deployment or a full Server. */
export const SCHEDULE_GRACE_MS = 3_600_000;
export const SOURCE_KEPT_MS = 24 * 3_600_000;

export type GroupVolume = {
    id: string;
    appId: string;
    sharedVolumeId: string | null;
    containerMountPath: string;
    serverId: string | null;
    state: string;
    movingSince: Date | null;
};

/**
 * An App runs on the Server of every Volume it keeps or attaches, so the group grows until no App or Volume is left
 * out.
 */
export function moveGroup(volumeId: string, volumes: GroupVolume[]) {
    const baseOf = (volume: GroupVolume) => volume.sharedVolumeId ?? volume.id;
    const bases = new Set([volumeId]);
    const apps = new Set<string>();
    let grown = true;
    while (grown) {
        grown = false;
        for (const volume of volumes) {
            const inGroup = bases.has(baseOf(volume)) || apps.has(volume.appId);
            if (!inGroup) continue;
            if (!apps.has(volume.appId)) {
                apps.add(volume.appId);
                grown = true;
            }
            if (!bases.has(baseOf(volume))) {
                bases.add(baseOf(volume));
                grown = true;
            }
        }
    }
    return {
        volumes: volumes.filter((volume) => bases.has(volume.id) && !volume.sharedVolumeId),
        appIds: [...apps].sort(),
    };
}

export function groupRefusal(volumes: GroupVolume[], sourceServerId: string | null): string | undefined {
    if (volumes.some(({ movingSince }) => movingSince)) return "This Volume is already moving.";
    if (!sourceServerId)
        return "This Volume has not been made on a Server yet, so there is nothing to move. Deploy its App first.";
    const unready = volumes.find(({ state, serverId }) => serverId && state !== "READY");
    if (unready)
        return `${unready.containerMountPath} is being made or grown on its Server. Move it once that ended, or deploy its App again if it failed.`;
    const elsewhere = volumes.find(({ serverId }) => serverId && serverId !== sourceServerId);
    if (elsewhere)
        return `${elsewhere.containerMountPath} is on another Server than the Volume, so their App cannot run anywhere. Delete one of them first.`;
    return undefined;
}

export type MoveTarget = {
    id: string;
    name: string;
    status: string;
    roles: string[];
    schedulable: boolean;
    lostAt: Date | null;
    meshAddress: string | null;
    capabilities: string[] | null;
    roomBytes: number | null;
    /** What its volume filesystem can still be filled with (volume.service.ts `sparesOn`). */
    spareBytes: number | null;
};

/** `imageBytes` is what the Volumes' images are promised, `writtenBytes` what their files take, where it is known. */
export type MoveNeeds = {
    imageBytes: number;
    writtenBytes?: number;
    /** `App.appType` of what moves with the Volume: a Server runs each kind only with its role. */
    appTypes: readonly string[];
};

function roleRefusal({ name, roles }: MoveTarget, appTypes: readonly string[]) {
    if (appTypes.some((type) => type !== "APP") && !roles.includes("database"))
        return `${name} runs no databases. Give it the Databases role first.`;
    if (appTypes.includes("APP") && !roles.includes("general"))
        return `${name} does not run Apps. Give it the Apps role first.`;
    return undefined;
}

const readable = (bytes: number) => formatBytes(Math.max(bytes, 0));

export function targetRefusal(target: MoveTarget, sourceServerId: string, needs: MoveNeeds): string | undefined {
    const name = target.name;
    if (target.id === sourceServerId) return `The Volume is on ${name} already.`;
    if (!target.meshAddress)
        return `${name} runs an older Agent, which cannot take a Volume. Install it again to update it.`;
    const role = roleRefusal(target, needs.appTypes);
    if (role) return role;
    if (target.status !== "ACTIVE" || target.lostAt || !target.capabilities)
        return `${name} is not connected. Move the Volume once it is back.`;
    if (!target.schedulable) return `${name} takes no new Apps now, as during a drain or a restart. Try again later.`;
    if (!target.capabilities.includes("volume.copy"))
        return `${name}'s Agent cannot take a Volume yet. Update its Agent first.`;
    return roomRefusal(target, needs);
}

function roomRefusal(
    { name, roomBytes, spareBytes }: MoveTarget,
    { imageBytes, writtenBytes = 0 }: Pick<MoveNeeds, "imageBytes" | "writtenBytes">,
) {
    if (roomBytes === null || spareBytes === null)
        return `${name} has not reported its volume space yet. Try again in a minute.`;
    if (roomBytes < imageBytes)
        return `${name} has room for ${readable(roomBytes)} more of Volumes, and this move needs ${readable(imageBytes)}. Choose another Server, or delete Volumes on ${name}.`;
    if (spareBytes < writtenBytes)
        return `${name} has ${readable(spareBytes)} of Volume space to spare, with a tenth kept free, and the files of this move take ${readable(writtenBytes)}. Choose another Server, or delete Volumes or restore points on ${name}.`;
    return undefined;
}

/** Being removed, a Server's drain moves its Volumes off it. */
const SENDING = new Set(["ACTIVE", "DECOMMISSIONING"]);

export function sourceRefusal(source: Omit<MoveTarget, "roomBytes" | "spareBytes">): string | undefined {
    if (!source.meshAddress)
        return `${source.name} runs an older Agent, which cannot send a Volume. Install it again to update it.`;
    if (!SENDING.has(source.status) || source.lostAt || !source.capabilities)
        return `${source.name}, where the Volume is, is not connected. Move it once the Server is back, or restore a Backup on another Server.`;
    if (!source.capabilities.includes("volume.copy"))
        return `${source.name}'s Agent cannot send a Volume yet. Update its Agent first.`;
    return undefined;
}

/** The free share of the source's Volume space a copy beside running Apps needs; its Agent refuses one below 5%. */
const LIVE_FREE_SHARE = 0.06;

/** What the Apps write during the copy goes beside its snapshot, so a nearly full Server copies with them stopped. */
export const copiesLive = (space: { sizeBytes: number; freeBytes: number } | null | undefined) =>
    !space || space.freeBytes >= space.sizeBytes * LIVE_FREE_SHARE;

export type MoveFacts = {
    phase: MovePhase;
    /** Its Apps run while it copies; otherwise they are stopped for the whole copy. */
    live: boolean;
    now: Date;
    since: Date;
    held: boolean;
    sourceLost: boolean;
    targetLost: boolean;
    running: number;
    /** The target reported a container on one of the new images. */
    targetInUse: boolean;
    attempts: number;
    copies: { sent: string | null; received: string | null; error: string | null }[];
    appsStarted: boolean;
    /** The target's downloads of the Apps' images, while they still run: one that ended with an error says it. */
    images: { finished: boolean; error: string | null }[];
};

type MoveStep =
    | { kind: "copy" | "stop" | "await-stop" | "finish" | "swap" | "start" | "wait" | "done" }
    | { kind: "fail"; error: string };

const fail = (error: string): MoveStep => ({ kind: "fail", error });
const STAYS = "so the Volume stays where it was";

/**
 * Until the swap, anything that goes wrong ends the move back on the source; after it the move only goes forward.
 * Nothing moves on while its Compute is held after a restore.
 */
export function nextMoveStep(facts: MoveFacts): MoveStep {
    if (facts.held || facts.phase === "SCHEDULED") return { kind: "wait" };
    // The target still runs the containers of the lost time, which must not write beside the ones that start.
    if (facts.phase === "ADOPTED" && !facts.appsStarted && facts.targetInUse) return { kind: "wait" };
    if (facts.phase === "ADOPTED" || facts.phase === "MOVED" || facts.phase === "FAILED" || facts.phase === "CANCELLED")
        return { kind: facts.appsStarted ? "done" : "start" };
    if (facts.sourceLost)
        return fail("The Server the Volume is on stopped responding, so the Volume stays there and was not moved.");
    if (facts.targetLost)
        return fail("The Server the Volume was moving to stopped responding, so the Volume stays where it was.");
    const elapsed = facts.now.getTime() - facts.since.getTime();
    if (facts.phase === "STOPPING") return stoppingStep(facts, elapsed);
    return facts.phase === "COPYING" ? copyingStep(facts, elapsed) : finishingStep(facts, elapsed);
}

function stoppingStep(facts: MoveFacts, elapsed: number): MoveStep {
    if (facts.running === 0) return { kind: "finish" };
    if (elapsed > STOP_TIMEOUT_MS) return fail(`The Apps did not stop within 5 minutes, ${STAYS}. Try again.`);
    return { kind: "await-stop" };
}

function copyingStep(facts: MoveFacts, elapsed: number): MoveStep {
    const error = facts.copies.find((copy) => copy.error)?.error;
    if (facts.attempts === 0) return { kind: "copy" };
    if (error && facts.attempts < COPY_ATTEMPTS && !refusedForRoom(error)) return { kind: "copy" };
    if (error) return copyFailed(error);
    const step = copiedStep(facts, elapsed, { kind: "stop" }, COPY_TIMEOUT_MS, "24 hours");
    return step.kind === "stop" ? imagesStep(facts) : step;
}

/** What the Agent says of an image it could not download (agent/internal/runtime/tasks.go). */
const NOT_PULLED = "could not be pulled";

/** The Apps stop once the target can start them at once. An image with nothing to run there was downloaded too. */
function imagesStep({ images }: MoveFacts): MoveStep {
    const failed = images.find(({ error }) => error?.includes(NOT_PULLED));
    if (failed)
        return fail(`The other Server could not download an App's image, ${STAYS}. Move it again.\n${failed.error}`);
    return { kind: images.every(({ finished }) => finished) ? "stop" : "wait" };
}

function finishingStep(facts: MoveFacts, elapsed: number): MoveStep {
    const error = facts.copies.find((copy) => copy.error)?.error;
    if (error) return copyFailed(error);
    return facts.live
        ? copiedStep(facts, elapsed, { kind: "swap" }, FINISH_TIMEOUT_MS, "30 minutes")
        : copiedStep(facts, elapsed, { kind: "swap" }, COPY_TIMEOUT_MS, "24 hours");
}

/** What the Agent said is raw text, so it follows the product words on its own line. */
const copyFailed = (error: string) => fail(`The copy failed, ${STAYS}. Move it again.\n${error}`);

function copiedStep(facts: MoveFacts, elapsed: number, next: MoveStep, limitMs: number, limit: string): MoveStep {
    if (facts.copies.every(({ sent, received }) => sent && received))
        return facts.copies.some(({ sent, received }) => sent !== received)
            ? fail(`The copy differs from the Volume, ${STAYS}. Try again.`)
            : next;
    return elapsed > limitMs ? fail(`The copy did not finish within ${limit}, ${STAYS}.`) : { kind: "wait" };
}

/** Of the first pass, by what the images take on each side; what changes meanwhile is copied again after it. */
export function copyProgress(written: { source?: number; target?: number }[]) {
    const totalBytes = written.reduce((sum, { source = 0 }) => sum + source, 0);
    const copiedBytes = written.reduce((sum, { source = 0, target = 0 }) => sum + Math.min(source, target), 0);
    return { copiedBytes, totalBytes };
}

export const meshIp = (meshAddress: string) => meshAddress.split("/")[0] ?? meshAddress;
