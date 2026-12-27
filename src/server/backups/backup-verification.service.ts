import { randomUUID } from "node:crypto";
import type { AgentCapability } from "@/shared/agent-protocol/v1/capabilities";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import postgresImageMirrorService from "../apps/postgres-image-mirror.service";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import placementService from "../runtime/placement.service";
import { isClosedForNow, taskServers } from "../runtime/placement.utils";
import taskService from "../runtime/task.service";
import volumeService from "../runtime/volume.service";
import { verificationChanged } from "./backup-live.utils";
import { RUNNER_TIMEOUT_SECONDS, runnerImage, verificationTaskSource } from "./backup-task.utils";
import backupVerificationLifecycleService from "./backup-verification-lifecycle.service";
import databaseVerificationService from "./database-verification.service";
import postgresPhysicalVerificationService from "./postgres-physical-verification.service";
import { chooseTestServer } from "./restore-room.utils";
import { type TestRestore, type TestRestoreKind, testRestoreInclude } from "./test-restore.utils";
import volumeVerificationService from "./volume-verification.service";

export type TestRestoreImageWork = {
    kind: "volume.create";
    source: string;
    payload: { volume: string; sizeBytes: number };
};

/** The longest one waits for the room other Test restores take, or for its images. */
const WAIT_TIMEOUT_MS = 24 * 60 * 60_000;
const ROOM_TAKEN =
    "Other test restores took the Servers' free Volume space for a day, so this Backup wasn't tested. Delete Volumes or restore points they no longer need, or add a Server, then test it again.";
/** What a Test restore that waits for room waits to make. */
const IMAGE = "the Volume its Test restore writes";
const NOT_STARTED = "Couldn't start the test restore on your Compute. Try again.";
const NO_OPEN_SERVER =
    "No Server of this Compute can test a Backup now: none with the Apps role is connected and open to new Replicas. Check the Compute's Servers, then test the Backup again.";
const OLD_SERVERS =
    "The Servers of this Compute run a Fastploy OS too old to test this Backup. Update Fastploy OS on the Compute page, then test the Backup again.";

/** What the wait of a Test restore nobody asked for says: an update of the Servers ends it, which the schedule outlasts. */
const WAITS_FOR_SERVER =
    "Waiting for a Server to test this Backup on: none with the Apps role is connected and open to new Replicas.";
const WAITS_FOR_ROOM =
    "Waiting for a Server that is closed or not connected now: the others lack the free Volume space to test this Backup.";
const WAITS_FOR_UPDATE =
    "Waiting for a Fastploy OS update: the Servers of this Compute can't test this Backup until they run a newer version.";

const WAITS_FOR_IMAGES =
    "Waiting for the PostgreSQL images this Backup is tested with, which Fastploy is copying to this Compute.";
const WAITS_FOR_STORAGE =
    "Waiting for this Compute's image storage, which doesn't answer. Check the Compute's Servers.";
const IMAGES_NOT_COPIED =
    "Fastploy couldn't copy the PostgreSQL images to this Compute for a day, so this Backup wasn't tested. Check the Compute's Servers, then test it again.";

const KINDS: Record<string, TestRestoreKind> = {
    DATABASE_LOGICAL: databaseVerificationService,
    POSTGRES_PHYSICAL_FULL: postgresPhysicalVerificationService,
    POSTGRES_PHYSICAL_INCREMENTAL: postgresPhysicalVerificationService,
    VOLUME: volumeVerificationService,
};

const triedOf = ({ id, volumeHandle }: TestRestore) => ({ id, volumeHandle });

const kindOf = (kind: string) => {
    const testRestore = KINDS[kind];
    if (!testRestore) throw new ServiceException("This Backup is no longer available.");
    return testRestore;
};

/**
 * Every Test restore fills a throwaway Volume, so it never takes the room of a Server's root disk. A Server with the
 * room is chosen first, then makes the Volume, then runs the task; the Volume goes however the Test restore ends
 * (backup-verification-lifecycle.service.ts).
 */
class BackupVerificationService {
    async start(
        organizationId: string,
        artifactId: string,
        options: { trigger?: "MANUAL" | "AFTER_BACKUP" | "SCHEDULED"; scheduleSlot?: Date } = {},
    ) {
        const artifact = await dataAccess.client.backupArtifact.findFirst({
            where: {
                id: artifactId,
                kind: { in: Object.keys(KINDS) },
                completedAt: { not: null },
                deletedAt: null,
                run: { organizationId, status: "COMPLETED" },
            },
            select: { id: true },
        });
        if (!artifact) throw new ServiceException("This Backup is no longer available.");
        runnerImage();
        const verification = await backupVerificationLifecycleService.create(randomUUID(), artifact.id, options);
        const failure = await this.place(verification.id);
        if (failure) throw new ServiceException(failure);
        return verification;
    }

    /** Chooses its Server, or leaves it waiting for the worker's next tick. Answers why it failed, when it did. */
    async place(verificationId: string): Promise<string | undefined> {
        const test = await dataAccess.client.backupVerification.findFirst({
            where: { id: verificationId, status: "PENDING", serverId: null, taskId: null },
            include: testRestoreInclude,
        });
        if (!test) return undefined;
        let failure: { code: string; message: string } | undefined;
        try {
            const refusal = await this.chooseServer(test);
            if (refusal)
                failure = {
                    code: refusal === IMAGES_NOT_COPIED ? "IMAGES_NOT_COPIED" : "NO_ROOM_TO_TEST",
                    message: refusal,
                };
        } catch (error) {
            const known = error instanceof ServiceException;
            if (!known) console.error("[BackupVerification] A test restore could not start.", verificationId, error);
            failure = { code: "SCHEDULE_FAILED", message: known ? error.message : NOT_STARTED };
        }
        if (!failure) return undefined;
        const ended = await backupVerificationLifecycleService.fail(triedOf(test), failure.code, failure.message);
        return ended ? failure.message : undefined;
    }

    private async chooseServer(test: TestRestore): Promise<string | undefined> {
        const { neededBytes, needs, nearServerId, postgresImages = [] } = await kindOf(test.artifact.kind).plan(test);
        const { computeId } = test.artifact.run.policy;
        // Someone who asks for a Test restore is told at once; any other waits, as its Backup is not at fault.
        const asked = test.trigger === "MANUAL";
        const imageWait = await this.imageWait(computeId, postgresImages, asked);
        if (imageWait) {
            if (test.errorMessage !== imageWait) await this.keepWait(test.id, imageWait);
            else if (imageWait === WAITS_FOR_IMAGES && test.updatedAt.getTime() + WAIT_TIMEOUT_MS < Date.now())
                return IMAGES_NOT_COPIED;
            return undefined;
        }
        const choice = await placementService.withPlacement(computeId, async (tx, state) => {
            const keyed = await tx.computeNode.findMany({
                where: { computeId },
                select: { id: true },
            });
            const open = taskServers("", state.servers, state.replicas, new Set(keyed.map(({ id }) => id)), "FASTPLOY");
            if (open.length === 0) return asked ? { refusal: NO_OPEN_SERVER } : { wait: WAITS_FOR_SERVER };
            const able = open.filter(({ capabilities }) => hasAll(capabilities, needs));
            if (able.length === 0) return asked ? { refusal: OLD_SERVERS } : { wait: WAITS_FOR_UPDATE };
            const ids = able
                .map(({ id }) => id)
                .sort((a, b) => Number(b === nearServerId) - Number(a === nearServerId));
            const rooms = await volumeService.testRoomsOn(tx, ids);
            const chosen = chooseTestServer(
                ids.flatMap((id) => rooms.get(id) ?? []),
                neededBytes,
            );
            if ("serverId" in chosen)
                await tx.backupVerification.updateMany({
                    where: { id: test.id, status: "PENDING", serverId: null },
                    data: { serverId: chosen.serverId, volumeBytes: BigInt(neededBytes), errorMessage: null },
                });
            const until = test.updatedAt.getTime() + WAIT_TIMEOUT_MS;
            if ("wait" in chosen) return { ...chosen, until, expired: ROOM_TAKEN };
            if ("serverId" in chosen || asked) return chosen;
            if (able.length < open.length) return { wait: WAITS_FOR_UPDATE };
            return state.servers.some(isClosedForNow)
                ? { wait: WAITS_FOR_ROOM, until, expired: chosen.refusal }
                : chosen;
        });
        if ("refusal" in choice) return choice.refusal;
        if ("wait" in choice) {
            if (test.errorMessage !== choice.wait) await this.keepWait(test.id, choice.wait);
            else if ("until" in choice && choice.until < Date.now()) return choice.expired;
            return undefined;
        }
        verificationChanged(test.id);
        signalNodeWork(choice.serverId);
        return undefined;
    }

    /** A release's PostgreSQL images reach a Compute's registry minutes after it, and a Server pulls them only there. */
    private async imageWait(computeId: string, images: string[], asked: boolean): Promise<string | undefined> {
        if (images.length === 0) return undefined;
        try {
            return (await postgresImageMirrorService.copiedOrCopying(computeId, images)) ? undefined : WAITS_FOR_IMAGES;
        } catch (error) {
            if (asked) throw error;
            if (!(error instanceof ServiceException))
                console.warn(`[BackupVerification] Compute ${computeId}'s image storage did not answer.`, error);
            return WAITS_FOR_STORAGE;
        }
    }

    /** The Agent counts an image queued for deletion until it is gone, so while its room is needed they wait for it. */
    async workFor(serverId: string): Promise<TestRestoreImageWork[]> {
        const verifications = await dataAccess.client.backupVerification.findMany({
            where: { serverId, status: "PENDING", taskId: null, volumeHandle: { not: null } },
            orderBy: { createdAt: "asc" },
            select: { id: true, errorMessage: true, volumeHandle: true, volumeBytes: true },
        });
        const waiting = verifications.map(({ id, errorMessage }) => ({
            wait: errorMessage,
            keep: (from: string | null, to: string | null) => this.keepWait(id, to, from),
        }));
        if (await volumeService.holdsBack(serverId, IMAGE, waiting)) return [];
        return verifications.map(({ volumeHandle, volumeBytes }) => ({
            kind: "volume.create",
            source: `create:${volumeHandle}`,
            payload: { volume: volumeHandle as string, sizeBytes: Number(volumeBytes) },
        }));
    }

    /** Why it waits, unless it no longer says `from`. */
    private async keepWait(id: string, errorMessage: string | null, from?: string | null) {
        const { count } = await dataAccess.client.backupVerification.updateMany({
            where: { id, status: "PENDING", taskId: null, errorMessage: from },
            data: { errorMessage },
        });
        if (count > 0) verificationChanged(id);
    }

    async isImage(handle: string): Promise<boolean> {
        const verification = await dataAccess.client.backupVerification.findUnique({
            where: { volumeHandle: handle },
            select: { id: true },
        });
        return verification !== null;
    }

    async recordImage(
        serverId: string,
        handle: string,
        outcome: { state: string; error: string | null },
    ): Promise<void> {
        const verification = await dataAccess.client.backupVerification.findUnique({
            where: { volumeHandle: handle },
            select: { id: true, status: true, taskId: true },
        });
        if (verification?.status !== "PENDING" || verification.taskId) return;
        if (outcome.state !== "SUCCEEDED") {
            const keep = (wait: string) => this.keepWait(verification.id, wait);
            if (await volumeService.waitForDeletions(serverId, outcome.error, IMAGE, keep)) return;
            await backupVerificationLifecycleService.fail(
                { id: verification.id, volumeHandle: handle },
                "VOLUME_IMAGE_FAILED",
                `The Server couldn't make a Volume to test the restore in: ${outcome.error ?? "no reason given"}.`,
            );
            return;
        }
        await this.startTask(verification.id, handle).catch((error: unknown) =>
            backupVerificationLifecycleService.fail(
                { id: verification.id, volumeHandle: handle },
                "SCHEDULE_FAILED",
                error instanceof ServiceException ? error.message : NOT_STARTED,
            ),
        );
    }

    private async startTask(verificationId: string, volumeHandle: string): Promise<void> {
        const test = await dataAccess.client.backupVerification.findUniqueOrThrow({
            where: { id: verificationId, volumeHandle },
            include: testRestoreInclude,
        });
        const { artifact, serverId } = test;
        const { appId } = artifact.run.policy;
        if (!serverId || !appId) throw new ServiceException("This Backup is no longer available.");
        const task = await taskService.startOwn({
            appId,
            source: verificationTaskSource(test.id, test.attempt),
            timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
            placement: { serverId },
            needs: [],
            ...(await kindOf(artifact.kind).containers(test, volumeHandle)),
        });
        const started = await dataAccess.client.backupVerification.updateMany({
            where: { id: test.id, volumeHandle, status: "PENDING", taskId: null },
            data: { status: "RUNNING", startedAt: new Date(), taskId: task.id, errorMessage: null },
        });
        // Stopped, or failed and tried again, while its image was being made.
        if (started.count !== 1) await taskService.cancel(task.id);
    }
}

const hasAll = (capabilities: readonly string[], needs: readonly AgentCapability[]) =>
    needs.every((need) => capabilities.includes(need));

const backupVerificationService = new BackupVerificationService();
export default backupVerificationService;
