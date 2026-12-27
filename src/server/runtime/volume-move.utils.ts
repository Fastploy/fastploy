import { formatBytes } from "@/shared/format/number";

export type MovePhase = "STOPPING" | "COPYING" | "MOVED" | "FAILED";

/** The longest stop grace period, and more. */
export const STOP_TIMEOUT_MS = 5 * 60_000;
/** As the Agents bound them, plus the time their results take to come back. */
export const COPY_TIMEOUT_MS = 24 * 3_600_000 + 15 * 60_000;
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
    if (!target.capabilities.includes("volumes") || !target.capabilities.includes("volume.images"))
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
    if (!source.capabilities.includes("volumes"))
        return `${source.name}'s Agent cannot send a Volume yet. Update its Agent first.`;
    return undefined;
}

export type MoveFacts = {
    phase: MovePhase;
    now: Date;
    since: Date;
    held: boolean;
    sourceLost: boolean;
    targetLost: boolean;
    running: number;
    copies: { sent: string | null; received: string | null; error: string | null }[];
    appsStarted: boolean;
};

type MoveStep = { kind: "stop" | "copy" | "swap" | "start" | "wait" | "done" } | { kind: "fail"; error: string };

const fail = (error: string): MoveStep => ({ kind: "fail", error });

/**
 * Until the swap, anything that goes wrong ends the move back on the source; after it the move only goes forward.
 * Nothing moves on while its Compute is held after a restore.
 */
export function nextMoveStep(facts: MoveFacts): MoveStep {
    if (facts.held) return { kind: "wait" };
    if (facts.phase === "MOVED" || facts.phase === "FAILED") return endedStep(facts);
    if (facts.sourceLost)
        return fail("The Server the Volume is on stopped responding, so the Volume stays there and was not moved.");
    if (facts.targetLost)
        return fail("The Server the Volume was moving to stopped responding, so the Volume stays where it was.");
    const elapsed = facts.now.getTime() - facts.since.getTime();
    return facts.phase === "STOPPING" ? stoppingStep(facts, elapsed) : copyingStep(facts, elapsed);
}

function endedStep(facts: MoveFacts): MoveStep {
    return { kind: facts.appsStarted ? "done" : "start" };
}

function stoppingStep(facts: MoveFacts, elapsed: number): MoveStep {
    if (facts.running === 0) return { kind: "copy" };
    if (elapsed > STOP_TIMEOUT_MS)
        return fail("The Apps did not stop within 5 minutes, so the Volume stays where it was. Try again.");
    return { kind: "stop" };
}

function copyingStep(facts: MoveFacts, elapsed: number): MoveStep {
    const failed = facts.copies.find(({ error }) => error);
    // What the Agent said is raw text, so it follows the product words on its own line.
    if (failed?.error)
        return fail(`The copy failed, so the Volume stays where it was. Move it again.\n${failed.error}`);
    if (facts.copies.every(({ sent, received }) => sent && received)) {
        if (facts.copies.some(({ sent, received }) => sent !== received))
            return fail("The copy's files differ from the Volume's, so the Volume stays where it was. Try again.");
        return { kind: "swap" };
    }
    if (elapsed > COPY_TIMEOUT_MS)
        return fail("The copy did not finish within 24 hours, so the Volume stays where it was.");
    return { kind: "wait" };
}

export const meshIp = (meshAddress: string) => meshAddress.split("/")[0] ?? meshAddress;
