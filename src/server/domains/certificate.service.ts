import { createHash, X509Certificate } from "node:crypto";
import type { AcmeDelegation, Certificate } from "@prisma/client";
import acmeAdapter, { type DnsChallenge } from "../adapters/acme.adapter";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import acmeDelegationService from "./acme-delegation.service";
import { AcmeDnsCheckUtils } from "./acme-dns-check.utils";
import { covers } from "./certificate-name.utils";
import generatedDomainService from "./generated-domain.service";

const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";
const DAY_MS = 86_400_000;
/** Renewal starts 30 days before expiry, or halfway through a certificate shorter than 60 days. */
const RENEW_BEFORE_MS = 30 * DAY_MS;
/** How long the worker waits for a challenge value to reach every authoritative nameserver. */
const PROPAGATION_MS = 3 * 60_000;
/** How long the worker waits for `_acme-challenge.<name>` to reach the delegation, as a record just written does. */
const DELEGATION_MS = 60_000;
/** After a failure, the next attempt waits 5 minutes, doubling up to 6 hours. */
const FIRST_RETRY_MS = 5 * 60_000;
const LAST_RETRY_MS = 6 * 3_600_000;
/** The rest wait for the next pass. */
const ORDERS_PER_PASS = 10;

/** Names are sorted. */
type WantedCertificate = { names: string[]; delegation: AcmeDelegation };

export type IssuedCertificate = Pick<Certificate, "id" | "names" | "chain" | "fingerprint" | "encryptedKey"> & {
    /** The Compute's own wildcard answers names no App domain serves. */
    computeWide: boolean;
};

export type CertificateStatus = {
    ready: boolean;
    expiresAt: Date | null;
    /** Both null once an attempt succeeded. */
    failedAt: Date | null;
    error: string | null;
};

const sorted = (names: string[]) => [...new Set(names)].sort();
const fingerprintOf = (chain: string) => createHash("sha256").update(chain).digest("hex");

export function renewalOf(notBefore: Date, notAfter: Date): Date {
    const lifetime = notAfter.getTime() - notBefore.getTime();
    return new Date(notAfter.getTime() - Math.min(RENEW_BEFORE_MS, lifetime / 2));
}

export function retryAfter(failures: number, now: Date): Date {
    return new Date(now.getTime() + Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1)));
}

/** A hostname deeper than one label below its Domain, which the Domain's wildcard does not cover. */
const deeperThanWildcard = (hostname: string, domain: string) =>
    hostname.endsWith(`.${domain}`) && hostname.slice(0, -(domain.length + 1)).includes(".");

/**
 * Ordered over the DNS challenge at the delegation every Compute and Domain already has, once the value reached every
 * authoritative nameserver. The key is kept encrypted and sealed to each Server whose proxy routes the names. A Compute
 * has one certificate for its generated domains, one per verified Domain (`d` and `*.d`) whose wildcard or App
 * domains it serves, and one per hostname deeper than its Domain's wildcard.
 */
class CertificateService {
    async wantedFor(computeId: string): Promise<WantedCertificate[]> {
        const computeDomain = await generatedDomainService.computeDomain(computeId);
        const wanted: WantedCertificate[] = [
            { names: [`*.${computeDomain}`], delegation: await acmeDelegationService.forCompute(computeId) },
        ];
        const domains = await dataAccess.client.domain.findMany({
            // The domain's wildcard points here, or an App here uses a hostname below it.
            where: {
                status: "VERIFIED",
                OR: [{ computeId }, { appDomains: { some: { app: { environment: { computeId } } } } }],
            },
            select: {
                id: true,
                name: true,
                organizationId: true,
                appDomains: { select: { hostname: true }, where: { app: { environment: { computeId } } } },
            },
            orderBy: { name: "asc" },
        });
        for (const domain of domains) {
            const delegation = await acmeDelegationService.forDomain(domain);
            wanted.push({ names: sorted([domain.name, `*.${domain.name}`]), delegation });
            for (const hostname of sorted(domain.appDomains.map((appDomain) => appDomain.hostname))) {
                if (deeperThanWildcard(hostname, domain.name)) wanted.push({ names: [hostname], delegation });
            }
        }
        return wanted;
    }

    /** New names get a row, names no longer wanted lose theirs. */
    async sync(computeId: string): Promise<void> {
        const wanted = await this.wantedFor(computeId);
        const existing = await dataAccess.client.certificate.findMany({
            where: { computeId },
            select: { id: true, names: true, delegationId: true },
        });
        const key = (names: string[]) => names.join(" ");
        const wantedKeys = new Set(wanted.map(({ names }) => key(names)));
        const stale = existing.filter(({ names }) => !wantedKeys.has(key(names)));
        if (stale.length > 0)
            await dataAccess.client.certificate.deleteMany({ where: { id: { in: stale.map(({ id }) => id) } } });
        const known = new Set(existing.map(({ names }) => key(names)));
        for (const { names, delegation } of wanted) {
            if (known.has(key(names))) continue;
            await dataAccess.client.certificate.create({ data: { computeId, names, delegationId: delegation.id } });
        }
    }

    /** Whatever their latest attempt did. */
    async issuedFor(computeId: string): Promise<IssuedCertificate[]> {
        const rows = await dataAccess.client.certificate.findMany({
            where: { computeId, chain: { not: null }, encryptedKey: { not: null } },
            select: {
                id: true,
                names: true,
                chain: true,
                fingerprint: true,
                encryptedKey: true,
                delegation: { select: { computeId: true } },
            },
            orderBy: { createdAt: "asc" },
        });
        return rows.map(({ delegation, ...certificate }) => ({ ...certificate, computeWide: !!delegation.computeId }));
    }

    /** Not ready while there is none yet. */
    async statusFor(computeId: string, hostname: string): Promise<CertificateStatus> {
        const rows = await dataAccess.client.certificate.findMany({
            where: { computeId },
            select: { names: true, chain: true, notAfter: true, failedAt: true, lastError: true },
        });
        const row = rows.find(({ names }) => covers(names, hostname));
        return {
            ready: !!row?.chain,
            expiresAt: row?.notAfter ?? null,
            failedAt: row?.failedAt ?? null,
            error: row?.lastError ?? null,
        };
    }

    keyOf(certificate: Pick<Certificate, "encryptedKey">): string {
        if (!certificate.encryptedKey) throw new Error("The certificate has no key yet.");
        return CryptoUtils.decrypt(certificate.encryptedKey);
    }

    /** Due: never issued, due for renewal, or failed and past their wait. */
    async reconcile(now = new Date()): Promise<void> {
        const computes = await dataAccess.client.compute.findMany({
            where: { generation: 2, status: { not: "DECOMMISSIONING" }, nodes: { some: {} } },
            select: { id: true },
        });
        for (const { id } of computes) {
            await this.sync(id).catch((error: unknown) =>
                console.error(`[Certificates] Compute ${id}'s certificates could not be listed.`, error),
            );
        }
        const due = await dataAccess.client.certificate.findMany({
            where: {
                computeId: { in: computes.map(({ id }) => id) },
                OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
            },
            include: { delegation: true },
            orderBy: [{ nextAttemptAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
            take: ORDERS_PER_PASS,
        });
        for (const certificate of due) await this.issue(certificate, now);
    }

    async issue(certificate: Certificate & { delegation: AcmeDelegation }, now = new Date()): Promise<void> {
        try {
            if (certificate.delegation.computeId)
                await generatedDomainService.delegateCompute(certificate.delegation.computeId);
            const { chain, key } = await this.order(certificate.names, certificate.delegation);
            const leaf = new X509Certificate(chain);
            await dataAccess.client.certificate.update({
                where: { id: certificate.id },
                data: {
                    status: "ISSUED",
                    chain,
                    fingerprint: fingerprintOf(chain),
                    encryptedKey: CryptoUtils.encrypt(key),
                    notAfter: leaf.validToDate,
                    renewAt: renewalOf(leaf.validFromDate, leaf.validToDate),
                    nextAttemptAt: renewalOf(leaf.validFromDate, leaf.validToDate),
                    issuedAt: now,
                    lastError: null,
                    failedAt: null,
                    failures: 0,
                },
            });
            console.log(`[Certificates] Issued ${certificate.names.join(", ")}, valid until ${leaf.validTo}.`);
            // Each Server's proxy document now carries it: the Servers take it at once rather than at their next poll.
            const servers = await dataAccess.client.computeNode.findMany({
                where: { computeId: certificate.computeId },
                select: { id: true },
            });
            for (const { id } of servers) signalNodeWork(id);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const failures = certificate.failures + 1;
            await dataAccess.client.certificate.update({
                where: { id: certificate.id },
                data: {
                    status: "FAILED",
                    lastError: message.slice(0, 2000),
                    failedAt: now,
                    failures,
                    nextAttemptAt: retryAfter(failures, now),
                },
            });
            console.warn(`[Certificates] ${certificate.names.join(", ")} could not be issued: ${message}`);
        }
    }

    async order(names: string[], delegation: AcmeDelegation): Promise<{ chain: string; key: string }> {
        const target = acmeDelegationService.target(delegation);
        const account = await this.account();
        const answer = async ({ name, value }: DnsChallenge) => {
            await AcmeDnsCheckUtils.waitForDelegation(name, target, DELEGATION_MS);
            await acmeDelegationService.publishValue(delegation, value);
            await AcmeDnsCheckUtils.waitForTxt(target, value, PROPAGATION_MS);
        };
        const withdraw = ({ value }: DnsChallenge) => acmeDelegationService.removeValue(delegation, value);
        const result = await acmeAdapter.order(account, { names, answer, withdraw });
        if (result.accountUrl !== account.accountUrl) {
            await dataAccess.client.acmeAccount.update({
                where: { directoryUrl: account.directoryUrl },
                data: { accountUrl: result.accountUrl },
            });
        }
        return { chain: result.chain, key: result.key };
    }

    /** Its key is made and kept encrypted on first use. */
    private async account() {
        const directoryUrl = process.env.FP_ACME_DIRECTORY_URL?.trim() || LETS_ENCRYPT;
        const email = process.env.FP_ACME_EMAIL?.trim() || undefined;
        const stored =
            (await dataAccess.client.acmeAccount.findUnique({ where: { directoryUrl } })) ??
            (await dataAccess.client.acmeAccount.upsert({
                where: { directoryUrl },
                create: { directoryUrl, encryptedKey: CryptoUtils.encrypt(await acmeAdapter.createAccountKey()) },
                update: {},
            }));
        return {
            directoryUrl,
            accountKey: CryptoUtils.decrypt(stored.encryptedKey),
            accountUrl: stored.accountUrl,
            email,
        };
    }
}

const certificateService = new CertificateService();
export default certificateService;
