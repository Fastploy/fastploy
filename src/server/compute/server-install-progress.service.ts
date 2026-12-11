import { Prisma } from "@prisma/client";
import { AGENT_INSTALL_STEPS, type AgentProgress, type ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";
import { ComputeRegistrationTokenUtils } from "./compute-registration-token.utils";
import serverActivationService from "./server-activation.service";
import { EnrollmentRefusedError, refuseEnrollmentToken, SETUP_CODE_REFUSED } from "./server-enrollment.utils";

const SETUP_CODE_STEPS: readonly string[] = ["preflight", "enroll"] satisfies AgentProgress["step"][];
const STATES: readonly string[] = ["RUNNING", "SUCCEEDED", "FAILED", "SKIPPED"] satisfies AgentProgress["state"][];

type Installation = { setupCodeId: string; computeId: string };
type StepRow = { step: string; state: string; detail: string | null };
type ReportedStep = StepRow & Pick<AgentProgress, "step" | "state">;
type InstallingServer = {
    id: string;
    status: string;
    enrollmentTokenId: string | null;
    securityApplyError: string | null;
};
type ServerInstall = { steps: ReportedStep[]; serverName: string | null };

/** Packages from a slow mirror take many minutes, and a step reports only as it starts and ends. */
const LONGEST_STEP_MS = 30 * 60_000;

const isReported = <T extends StepRow>(row: T): row is T & ReportedStep =>
    (AGENT_INSTALL_STEPS as readonly string[]).includes(row.step) && STATES.includes(row.state);

/** Its installer is done, but the Server joins its Compute only once its firewall is confirmed. */
function untilActive(step: ReportedStep, error: string | null): ReportedStep {
    if (step.step !== "installed" || step.state !== "SUCCEEDED") return step;
    const detail = ["The Server takes Apps once its firewall is on.", error].filter(Boolean).join(" ");
    return { ...step, state: "RUNNING", detail };
}

const stepOrder = ({ step }: ReportedStep) => AGENT_INSTALL_STEPS.indexOf(step);

/**
 * The latest report says where an install stands: a command run again reports its first steps over while a later step
 * still holds the failure of the run before.
 */
function installState(
    steps: (ReportedStep & { updatedAt: Date })[],
    error: string | null,
    now: Date,
): ServerInstallState {
    const [latest] = steps.toSorted(
        (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || stepOrder(b) - stepOrder(a),
    );
    if (!latest) return { state: "SILENT", step: "enroll", detail: null, reportedAt: null };
    const { step, state, detail } = untilActive(latest, error);
    const silent = now.getTime() - latest.updatedAt.getTime() > LONGEST_STEP_MS;
    return {
        state: state === "FAILED" ? "FAILED" : silent ? "SILENT" : "INSTALLING",
        step,
        detail,
        reportedAt: latest.updatedAt.toISOString(),
    };
}

/** Malformed is refused as unknown is. */
function findSetupCode(setupCode: string) {
    try {
        ComputeRegistrationTokenUtils.normalize(setupCode);
    } catch {
        return null;
    }
    return dataAccess.client.computeRegistrationToken.findUnique({
        where: { tokenHash: ComputeRegistrationTokenUtils.hash(setupCode) },
        select: {
            id: true,
            computeId: true,
            usedAt: true,
            expiresAt: true,
            compute: { select: { generation: true, status: true, organization: { select: { platformStatus: true } } } },
        },
    });
}

async function writeReport({ setupCodeId, computeId }: Installation, progress: AgentProgress, now: Date) {
    const step = { state: progress.state, detail: progress.detail, updatedAt: now };
    await dataAccess.client.$transaction(async (transaction) => {
        await transaction.serverInstallation.upsert({
            where: { id: setupCodeId },
            create: { id: setupCodeId, computeId, createdAt: now, updatedAt: now },
            update: { updatedAt: now },
        });
        await transaction.serverInstallStep.upsert({
            where: { setupCodeId_step: { setupCodeId, step: progress.step } },
            create: { setupCodeId, step: progress.step, ...step },
            update: step,
        });
    });
}

class ServerInstallProgressService {
    /** Every refusal is the same, so a caller learns nothing it did not know. */
    async installationOf(setupCode: string, now = new Date()): Promise<Installation> {
        const token = await findSetupCode(setupCode);
        try {
            refuseEnrollmentToken(token, now);
        } catch (error) {
            if (error instanceof EnrollmentRefusedError) throw new EnrollmentRefusedError(SETUP_CODE_REFUSED);
            throw error;
        }
        if (token.usedAt) throw new EnrollmentRefusedError(SETUP_CODE_REFUSED);
        return { setupCodeId: token.id, computeId: token.computeId };
    }

    async recordBySetupCode(setupCode: string, progress: AgentProgress, now = new Date()) {
        if (!SETUP_CODE_STEPS.includes(progress.step)) {
            throw new EnrollmentRefusedError("Report this step as a signed request.");
        }
        await this.record(await this.installationOf(setupCode, now), progress, now);
    }

    async recordForServer(serverId: string, progress: AgentProgress, now = new Date()) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId, generation: 2 },
            select: { computeId: true, enrollmentTokenId: true },
        });
        if (!server?.enrollmentTokenId) throw new EnrollmentRefusedError("This Server has no installation.");
        await this.record({ setupCodeId: server.enrollmentTokenId, computeId: server.computeId }, progress, now);
        if (progress.step === "installed") await serverActivationService.activate(serverId);
    }

    async installOf(computeId: string, setupCode: string): Promise<ServerInstall> {
        const token = await findSetupCode(setupCode);
        if (token?.computeId !== computeId) return { steps: [], serverName: null };
        const [steps, server] = await Promise.all([
            dataAccess.client.serverInstallStep.findMany({
                where: { setupCodeId: token.id },
                select: { step: true, state: true, detail: true },
            }),
            dataAccess.client.computeNode.findUnique({
                where: { enrollmentTokenId: token.id },
                select: { name: true, status: true, securityApplyError: true },
            }),
        ]);
        return {
            steps: steps
                .filter(isReported)
                .map((step) => (server?.status === "ENROLLING" ? untilActive(step, server.securityApplyError) : step))
                .sort((a, b) => stepOrder(a) - stepOrder(b)),
            serverName: server?.name ?? null,
        };
    }

    /** By Server ID, for each of the Servers that enrolled and has not joined its Compute yet. */
    async unfinishedInstalls(servers: InstallingServer[], now = new Date()): Promise<Map<string, ServerInstallState>> {
        const installing = servers.filter(({ status }) => status === "ENROLLING");
        if (installing.length === 0) return new Map();
        const rows = await dataAccess.client.serverInstallStep.findMany({
            where: { setupCodeId: { in: installing.flatMap(({ enrollmentTokenId }) => enrollmentTokenId ?? []) } },
            select: { setupCodeId: true, step: true, state: true, detail: true, updatedAt: true },
        });
        const steps = rows.filter(isReported);
        return new Map(
            installing.map(({ id, enrollmentTokenId, securityApplyError }) => [
                id,
                installState(
                    steps.filter(({ setupCodeId }) => setupCodeId === enrollmentTokenId),
                    securityApplyError,
                    now,
                ),
            ]),
        );
    }

    /**
     * Two first reports may both try to create the installation or step; the one refused writes once more, now
     * updating.
     */
    private async record(installation: Installation, progress: AgentProgress, now: Date) {
        try {
            await writeReport(installation, progress, now);
        } catch (error) {
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
            await writeReport(installation, progress, now);
        }
        liveChanges.publish({ topic: "compute", id: installation.computeId });
    }
}

const serverInstallProgressService = new ServerInstallProgressService();
export default serverInstallProgressService;
