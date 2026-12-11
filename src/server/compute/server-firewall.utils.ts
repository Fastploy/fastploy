import type { Prisma } from "@prisma/client";
import * as z from "zod";
import { lockdownZodModel } from "@/shared/model/compute-lockdown.model";
import { serverSecurityReportZodModel } from "@/shared/model/server-security-report.model";
import { reportsFirewall } from "@/shared/utils/server-security-findings.utils";

/** The Agent looks every few seconds and puts missing rules back; a report soon after may have come before that. */
const AGENT_REPAIR_MS = 5 * 60_000;

const reportedFirewall = z.object({ firewall: serverSecurityReportZodModel.shape.firewall });

/** What tells whether a Server's firewall works: how its last lockdown went, and its latest report. */
export const FIREWALL_EVIDENCE = {
    securityAppliedAt: true,
    securityFailedAt: true,
    securityApplyError: true,
    securityReport: { select: { facts: true, collectedAt: true } },
    compute: { select: { securityPolicy: { select: { lockdown: true } } } },
} satisfies Prisma.ComputeNodeSelect;

type FirewallEvidence = Prisma.ComputeNodeGetPayload<{ select: typeof FIREWALL_EVIDENCE }>;

/**
 * Whether the firewall protects the Server, or null while nothing says: the later of its last lockdown and its latest
 * report decides. A lockdown can fail for another reason than the firewall, and leaves the rules as they were, so after
 * one an earlier report of a missing firewall still holds and an earlier report of a working one proves nothing.
 */
export function firewallWorks(server: FirewallEvidence): boolean | null {
    const { securityAppliedAt: appliedAt, securityFailedAt: failedAt, securityReport: report, compute } = server;
    const reported = report
        ? reportsFirewall(
              reportedFirewall.parse(report.facts),
              // A Compute that never chose has the Standard lockdown.
              lockdownZodModel.parse(compute.securityPolicy?.lockdown ?? "STANDARD"),
          )
        : null;
    const triedAt = failedAt ?? appliedAt;
    if (report && (!triedAt || report.collectedAt >= triedAt)) return reported;
    if (failedAt) return reported ? null : false;
    return appliedAt ? true : null;
}

/** The Server reports that the firewall it applied is missing, and its Agent has not put it back. */
export function firewallGone(server: FirewallEvidence, now: Date) {
    const { securityAppliedAt: appliedAt, securityFailedAt: failedAt } = server;
    if (!appliedAt || failedAt || now.getTime() - appliedAt.getTime() < AGENT_REPAIR_MS) return false;
    return firewallWorks(server) === false;
}
