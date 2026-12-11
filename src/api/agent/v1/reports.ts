import agentSessionService from "@/server/compute/agent-session.service";
import serverMeshService from "@/server/compute/server-mesh.service";
import serverReachabilityService from "@/server/compute/server-reachability.service";
import serverSecurityService from "@/server/compute/server-security.service";
import serverStorageService from "@/server/compute/server-storage.service";
import { signalRestartOf } from "@/server/compute/system-update-signal.utils";
import runtimeReportService from "@/server/runtime/runtime-report.service";
import {
    agentFactsReportZodModel,
    agentMeshReportZodModel,
    agentStorageReportZodModel,
} from "@/shared/agent-protocol/v1/reports";
import { agentRuntimeRecordedZodModel, agentRuntimeReportZodModel } from "@/shared/agent-protocol/v1/runtime";
import { agentSecurityReportZodModel } from "@/shared/agent-protocol/v1/security-report";
import { serverSecurityReportZodModel } from "@/shared/model/server-security-report.model";
import { answer, bodyWithin, jsonOf, refuse } from "./answer";
import { recorded, type SignedServer, servedServer } from "./signed";

/** A security report is a few kilobytes; the Agent refuses to send one over 512 KiB. */
const MAX_SECURITY_REPORT_BYTES = 512 * 1024;
const MAX_FACTS_BYTES = 16 * 1024;
/** 256 peers and 64 probe nonces fit well inside. */
const MAX_MESH_BYTES = 64 * 1024;
/** 10,000 images and 10,000 orphans, each about 150 bytes, fit inside. */
const MAX_STORAGE_BYTES = 4 * 1024 * 1024;
/** A snapshot of 1,024 containers, each with the last 4 KiB of its log, fits inside. */
const MAX_RUNTIME_REPORT_BYTES = 8 * 1024 * 1024;

type Report = { limit: number; store: (server: SignedServer, report: unknown) => Promise<boolean> };

const REPORTS: Record<string, Report> = {
    security: {
        limit: MAX_SECURITY_REPORT_BYTES,
        async store(server, report) {
            if (!agentSecurityReportZodModel.safeParse(report).success) return false;
            await serverSecurityService.storeReport(server, serverSecurityReportZodModel.parse(report));
            await signalRestartOf(server.id);
            return true;
        },
    },
    facts: {
        limit: MAX_FACTS_BYTES,
        async store(server, report) {
            const parsed = agentFactsReportZodModel.safeParse(report);
            if (!parsed.success) return false;
            await agentSessionService.recordFacts(server.id, parsed.data);
            return true;
        },
    },
    mesh: {
        limit: MAX_MESH_BYTES,
        async store(server, report) {
            const parsed = agentMeshReportZodModel.safeParse(report);
            if (!parsed.success) return false;
            // The outside probe's nonces first, so the replan after the handshakes sees the Server's reachability.
            const nonces = parsed.data.probes.map(({ nonce }) => nonce);
            await serverReachabilityService.recordAnswers(server.id, nonces);
            await serverMeshService.recordReport(server.id, parsed.data);
            return true;
        },
    },
    storage: {
        limit: MAX_STORAGE_BYTES,
        async store(server, report) {
            const parsed = agentStorageReportZodModel.safeParse(report);
            if (!parsed.success) return false;
            await serverStorageService.recordReport(server.id, parsed.data);
            return true;
        },
    },
};

export function reportHandler(name: "security" | "facts" | "mesh" | "storage") {
    const report = REPORTS[name] as Report;
    return async (request: Request): Promise<Response> => {
        const body = await bodyWithin(request, report.limit);
        if (!body) return refuse(413, `The report is larger than ${report.limit / 1024} KiB.`);
        const server = await servedServer(request, body);
        if (server instanceof Response) return server;
        if (!(await report.store(server, jsonOf(body)))) return refuse(400, "The report is invalid.");
        return recorded();
    };
}

/** 409 for a gap or an epoch the control plane does not hold, which the Agent answers with a snapshot. */
export async function runtimeReport(request: Request): Promise<Response> {
    const body = await bodyWithin(request, MAX_RUNTIME_REPORT_BYTES);
    if (!body) return refuse(413, `The report is larger than ${MAX_RUNTIME_REPORT_BYTES / 1024 / 1024} MiB.`);
    const server = await servedServer(request, body);
    if (server instanceof Response) return server;
    const parsed = agentRuntimeReportZodModel.safeParse(jsonOf(body));
    if (!parsed.success) return refuse(400, "The report is invalid.");
    const outcome = await runtimeReportService.record(server.id, parsed.data);
    if (outcome.status !== 200) return refuse(outcome.status, outcome.error);
    await signalRestartOf(server.id);
    const { sequence, snapshot, lease } = outcome;
    return answer(agentRuntimeRecordedZodModel.parse({ sequence, snapshot, lease }));
}
