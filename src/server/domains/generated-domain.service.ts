import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import cloudflareDnsAdapter from "../adapters/cloudflare-dns.adapter";
import dataAccess from "../adapters/db.client";
import { entranceAddresses } from "../compute/entrance.utils";
import acmeDelegationService from "./acme-delegation.service";
import { PlatformDomainConfigUtils } from "./platform-domain-config.utils";

/** Compute labels people expect to belong to the platform itself, and the label challenges live under. */
const RESERVED_LABELS = new Set([
    "acme",
    "admin",
    "api",
    "app",
    "auth",
    "console",
    "dashboard",
    "docs",
    "fastploy",
    "help",
    "login",
    "mail",
    "status",
    "support",
    "www",
]);

const TOOL_LABEL = /^(storage|compute)-[a-f0-9]{12}$/;

/**
 * Generated domains sit one label below the Compute's (`web.acme.fastploy.app`), so one wildcard record and certificate
 * cover them: a new App is reachable over HTTPS as soon as it runs, and the certificate's key stays on the
 * Organization's own Servers.
 */
class GeneratedDomainService {
    platformDomain(): string {
        return PlatformDomainConfigUtils.name();
    }

    isGenerated(hostname: string): boolean {
        return hostname.endsWith(`.${this.platformDomain()}`);
    }

    /**
     * Chosen on first use from the Organization's name, with `-2`, `-3` for its next Computes, and never changes
     * afterwards.
     */
    async computeDomain(computeId: string): Promise<string> {
        return `${await this.computeLabel(computeId)}.${this.platformDomain()}`;
    }

    private async computeLabel(computeId: string): Promise<string> {
        const compute = await dataAccess.client.compute.findUniqueOrThrow({
            where: { id: computeId },
            select: { addressLabel: true, organization: { select: { name: true } } },
        });
        if (compute.addressLabel) return compute.addressLabel;
        const base = this.suggestLabel(compute.organization.name) || "compute";
        for (let index = 1; ; index++) {
            const label = withSuffix(base, index);
            if (RESERVED_LABELS.has(label) || TOOL_LABEL.test(label)) continue;
            try {
                const { count } = await dataAccess.client.compute.updateMany({
                    where: { id: computeId, addressLabel: null },
                    data: { addressLabel: label },
                });
                if (count === 1) return label;
                // Another request chose the label first.
                return (await dataAccess.client.compute.findUniqueOrThrow({ where: { id: computeId } }))
                    .addressLabel as string;
            } catch (error) {
                if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
            }
        }
    }

    assertAllowed(hostname: string, computeDomain: string): void {
        const label = hostname.endsWith(`.${computeDomain}`) ? hostname.slice(0, -(computeDomain.length + 1)) : "";
        if (!label || label.includes(".")) {
            throw new ServiceException(
                `Generated domains take one name below ${computeDomain}, like web.${computeDomain}.`,
            );
        }
        if (TOOL_LABEL.test(label)) throw new ServiceException(`${hostname} is reserved. Choose another name.`);
    }

    suggestLabel(...names: string[]): string {
        return names
            .join("-")
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/-{2,}/g, "-")
            .replace(/^-+/, "")
            .slice(0, 63)
            .replace(/-+$/, "");
    }

    /** Customer domains CNAME their wildcard to it, and it follows the Compute's entrances. */
    computeTarget(computeId: string): string {
        return `compute-${hash(`compute:${computeId}`)}.${this.platformDomain()}`;
    }

    async publishComputeTarget(computeId: string): Promise<void> {
        await this.publishAddresses(this.computeTarget(computeId), computeId);
    }

    /** So every generated domain resolves from the start. */
    async publishCompute(computeId: string): Promise<string> {
        const computeDomain = await this.delegateCompute(computeId);
        await this.publishAddresses(`*.${computeDomain}`, computeId);
        return computeDomain;
    }

    async delegateCompute(computeId: string): Promise<string> {
        const computeDomain = await this.computeDomain(computeId);
        const target = acmeDelegationService.target(await acmeDelegationService.forCompute(computeId));
        await cloudflareDnsAdapter.syncRecords(
            "CNAME",
            `_acme-challenge.${computeDomain}`,
            [target],
            computeRecordComment(computeId),
        );
        return computeDomain;
    }

    /** Refuses while the Compute's DNS lists no addresses. */
    private async publishAddresses(name: string, computeId: string): Promise<void> {
        const addresses = await entranceAddresses(computeId);
        await cloudflareDnsAdapter.syncRecords("A", name, addresses, computeRecordComment(computeId));
    }

    async republishCompute(computeId: string, addresses: string[]): Promise<void> {
        const comment = computeRecordComment(computeId);
        const computeDomain = await this.computeDomain(computeId);
        await cloudflareDnsAdapter.syncRecords("A", `*.${computeDomain}`, addresses, comment);
        await cloudflareDnsAdapter.syncRecords("A", this.computeTarget(computeId), addresses, comment);
    }

    /** Its wildcard, challenge delegation and target. */
    async unpublishCompute(computeId: string): Promise<void> {
        await cloudflareDnsAdapter.deleteRecordsByComment(computeRecordComment(computeId));
    }
}

function withSuffix(base: string, index: number) {
    const suffix = index === 1 ? "" : `-${index}`;
    return `${base.slice(0, 63 - suffix.length).replace(/-+$/, "")}${suffix}`;
}

function hash(value: string) {
    return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function computeRecordComment(computeId: string) {
    return `Fastploy Compute ${computeId}`;
}

const generatedDomainService = new GeneratedDomainService();
export default generatedDomainService;
