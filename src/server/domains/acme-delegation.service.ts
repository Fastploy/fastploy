import { randomUUID } from "node:crypto";
import type { AcmeDelegation } from "@prisma/client";
import cloudflareDnsAdapter from "../adapters/cloudflare-dns.adapter";
import dataAccess from "../adapters/db.client";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { PlatformDomainConfigUtils } from "./platform-domain-config.utils";

/** Challenge records live under this label of the platform domain, away from customer hostnames. */
const ACME_ZONE_LABEL = "acme";
/**
 * A domain and its wildcard validate at the same name, and every generated domain of a Compute shares its name, so a
 * first deployment issues many at once.
 */
const KEPT_CHALLENGE_VALUES = 16;

/**
 * DNS challenges, so certificates never depend on port 80 or on a proxy in front of the Compute. A customer points
 * `_acme-challenge.<domain>` at the delegation target once.
 */
class AcmeDelegationService {
    /** Each update reads the record's values and writes them back, so updates to one name take turns. */
    private readonly updates = new KeyedQueue();

    target(delegation: Pick<AcmeDelegation, "label">): string {
        return `${delegation.label}.${ACME_ZONE_LABEL}.${PlatformDomainConfigUtils.name()}`;
    }

    async forDomain(domain: { id: string; organizationId: string }): Promise<AcmeDelegation> {
        const existing = await dataAccess.client.acmeDelegation.findUnique({ where: { domainId: domain.id } });
        return existing ?? (await this.create({ organizationId: domain.organizationId, domainId: domain.id }));
    }

    async forCompute(computeId: string): Promise<AcmeDelegation> {
        const existing = await dataAccess.client.acmeDelegation.findUnique({ where: { computeId } });
        if (existing) return existing;
        const compute = await dataAccess.client.compute.findUniqueOrThrow({
            where: { id: computeId },
            select: { organizationId: true },
        });
        return this.create({ organizationId: compute.organizationId, computeId });
    }

    /** Beside the latest others. */
    async publishValue(delegation: AcmeDelegation, value: string): Promise<void> {
        await this.updateValues(delegation, (previous) =>
            [value, ...previous.filter((existing) => existing !== value)].slice(0, KEPT_CHALLENGE_VALUES),
        );
    }

    /** The others stay for orders still under way. */
    async removeValue(delegation: AcmeDelegation, value: string): Promise<void> {
        await this.updateValues(delegation, (previous) => previous.filter((existing) => existing !== value));
    }

    private async updateValues(delegation: AcmeDelegation, change: (previous: string[]) => string[]) {
        const name = this.target(delegation);
        await this.updates.run(name, async () => {
            const values = change(await cloudflareDnsAdapter.recordValues("TXT", name));
            await cloudflareDnsAdapter.syncRecords("TXT", name, values, this.comment(delegation));
        });
    }

    /** The delegation row goes with its Domain or Compute. */
    async clear(delegation: AcmeDelegation): Promise<void> {
        await cloudflareDnsAdapter.deleteRecords(this.target(delegation), ["TXT"]);
    }

    private async create(scope: { organizationId: string; domainId?: string; computeId?: string }) {
        return dataAccess.client.acmeDelegation.create({
            data: {
                ...scope,
                label: randomUUID(),
            },
        });
    }

    private comment(delegation: AcmeDelegation): string {
        return delegation.computeId
            ? `Fastploy Compute ${delegation.computeId}`
            : `Fastploy Domain ${delegation.domainId}`;
    }
}

const acmeDelegationService = new AcmeDelegationService();
export default acmeDelegationService;
