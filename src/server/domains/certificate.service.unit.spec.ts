const mocks = vi.hoisted(() => ({
    certificate: { findMany: vi.fn(), create: vi.fn(), deleteMany: vi.fn(), update: vi.fn() },
    domain: { findMany: vi.fn() },
    compute: { findMany: vi.fn() },
    computeNode: { findMany: vi.fn() },
    acmeAccount: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    order: vi.fn(),
    createAccountKey: vi.fn(),
    forCompute: vi.fn(),
    forDomain: vi.fn(),
    publishValue: vi.fn(),
    removeValue: vi.fn(),
    computeDomain: vi.fn(),
    delegateCompute: vi.fn(),
    waitForDelegation: vi.fn(),
    waitForTxt: vi.fn(),
    signalNodeWork: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            certificate: mocks.certificate,
            domain: mocks.domain,
            compute: mocks.compute,
            computeNode: mocks.computeNode,
            acmeAccount: mocks.acmeAccount,
        },
    },
}));
vi.mock("../adapters/acme.adapter", () => ({
    default: { order: mocks.order, createAccountKey: mocks.createAccountKey },
}));
vi.mock("./acme-delegation.service", () => ({
    default: {
        forCompute: mocks.forCompute,
        forDomain: mocks.forDomain,
        publishValue: mocks.publishValue,
        removeValue: mocks.removeValue,
        target: (delegation: { label: string }) => `${delegation.label}.acme.fastploy.app`,
    },
}));
vi.mock("./generated-domain.service", () => ({
    default: { computeDomain: mocks.computeDomain, delegateCompute: mocks.delegateCompute },
}));
vi.mock("./acme-dns-check.utils", () => ({
    AcmeDnsCheckUtils: { waitForDelegation: mocks.waitForDelegation, waitForTxt: mocks.waitForTxt },
}));
vi.mock("../compute/node-work-signal.utils", () => ({ signalNodeWork: mocks.signalNodeWork }));

import { createHash } from "node:crypto";
import type { AcmeOrder } from "../adapters/acme.adapter";
import { CryptoUtils } from "../utils/crypto.utils";
import certificateService, { renewalOf, retryAfter } from "./certificate.service";

/** A self-signed certificate for `*.acme.fastploy.app`, valid from 2026-12-01 to 2027-03-01. */
const CHAIN = `-----BEGIN CERTIFICATE-----
MIIBkDCCATagAwIBAgIUBF3hvHAbz0jivFY3z1l1FVZBYhcwCgYIKoZIzj0EAwIw
HjEcMBoGA1UEAwwTKi5hY21lLmZhc3RwbG95LmFwcDAeFw0yNjEyMDEwMDAwMDBa
Fw0yNzAzMDEwMDAwMDBaMB4xHDAaBgNVBAMMEyouYWNtZS5mYXN0cGxveS5hcHAw
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAT/WjpsFn9G4UODbmRK9PQXrhwifci1
ycnSjwoyLz4hv4XbtjHu9B7dmhk143pREDrp2ApWJ15eoWU25okQQLOio1IwUDAd
BgNVHQ4EFgQUFTtsJufHBT0It5c+PV9xmPSxq34wDwYDVR0TAQH/BAUwAwEB/zAe
BgNVHREEFzAVghMqLmFjbWUuZmFzdHBsb3kuYXBwMAoGCCqGSM49BAMCA0gAMEUC
IQD84jc3NVBsL8NsvPUdZqdF6QMXiqdcdGwZfWArWMj+PwIgfl/zoKRj2VX5Azar
hdjvqX4kH6TsaHoEnuQ2heGOPmQ=
-----END CERTIFICATE-----
`;
const NOW = new Date("2026-12-05T12:00:00Z");
const computeDelegation = { id: "del-compute", label: "4f1c", computeId: "compute-1", domainId: null };
const domainDelegation = { id: "del-domain", label: "9e2a", computeId: null, domainId: "domain-1" };
const row = (changes = {}) => ({
    id: "cert-1",
    computeId: "compute-1",
    delegationId: computeDelegation.id,
    names: ["*.acme.fastploy.app"],
    status: "PENDING",
    failures: 0,
    delegation: computeDelegation,
    ...changes,
});

beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.computeDomain.mockResolvedValue("acme.fastploy.app");
    mocks.forCompute.mockResolvedValue(computeDelegation);
    mocks.forDomain.mockResolvedValue(domainDelegation);
    mocks.acmeAccount.findUnique.mockResolvedValue({
        directoryUrl: "https://acme-v02.api.letsencrypt.org/directory",
        encryptedKey: CryptoUtils.encrypt("account key"),
        accountUrl: "https://acme/acct/1",
    });
    mocks.computeNode.findMany.mockResolvedValue([{ id: "server-1" }, { id: "server-2" }]);
});
afterEach(() => vi.restoreAllMocks());

describe("the certificates a Compute needs", () => {
    it("are its wildcard, each verified Domain's name and wildcard it serves, and each hostname deeper than that", async () => {
        mocks.domain.findMany.mockResolvedValue([
            {
                id: "domain-1",
                name: "example.com",
                organizationId: "org-1",
                appDomains: [
                    { hostname: "example.com" },
                    { hostname: "www.example.com" },
                    { hostname: "api.eu.example.com" },
                ],
            },
        ]);
        const wanted = await certificateService.wantedFor("compute-1");
        expect(wanted.map(({ names, delegation }) => [names, delegation.id])).toEqual([
            [["*.acme.fastploy.app"], "del-compute"],
            [["*.example.com", "example.com"], "del-domain"],
            [["api.eu.example.com"], "del-domain"],
        ]);
        // A Domain serves this Compute through its wildcard, or through a hostname an App here uses without one.
        expect(mocks.domain.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    status: "VERIFIED",
                    OR: [
                        { computeId: "compute-1" },
                        { appDomains: { some: { app: { environment: { computeId: "compute-1" } } } } },
                    ],
                },
            }),
        );
    });

    it("get a row each, and lose the rows of names no longer wanted", async () => {
        mocks.domain.findMany.mockResolvedValue([
            { id: "domain-1", name: "example.com", organizationId: "org-1", appDomains: [] },
        ]);
        mocks.certificate.findMany.mockResolvedValue([
            { id: "kept", names: ["*.acme.fastploy.app"], delegationId: "del-compute" },
            { id: "gone", names: ["old.example.org"], delegationId: "del-old" },
        ]);
        await certificateService.sync("compute-1");
        expect(mocks.certificate.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["gone"] } } });
        expect(mocks.certificate.create).toHaveBeenCalledExactlyOnceWith({
            data: { computeId: "compute-1", names: ["*.example.com", "example.com"], delegationId: "del-domain" },
        });
    });
});

describe("ordering a certificate", () => {
    it("answers each challenge once the name reaches the delegation and every nameserver has the value", async () => {
        mocks.order.mockImplementation(async (_account, order: AcmeOrder) => {
            await order.answer({ name: "acme.fastploy.app", value: "token-1" });
            await order.withdraw({ name: "acme.fastploy.app", value: "token-1" });
            return { chain: CHAIN, key: "key pem", accountUrl: "https://acme/acct/1" };
        });
        await certificateService.issue(row() as never, NOW);

        expect(mocks.delegateCompute).toHaveBeenCalledWith("compute-1");
        expect(mocks.order).toHaveBeenCalledWith(
            {
                directoryUrl: "https://acme-v02.api.letsencrypt.org/directory",
                accountKey: "account key",
                accountUrl: "https://acme/acct/1",
                email: undefined,
            },
            expect.objectContaining({ names: ["*.acme.fastploy.app"] }),
        );
        expect(mocks.waitForDelegation).toHaveBeenCalledWith("acme.fastploy.app", "4f1c.acme.fastploy.app", 60_000);
        expect(mocks.publishValue).toHaveBeenCalledWith(computeDelegation, "token-1");
        expect(mocks.waitForTxt).toHaveBeenCalledWith("4f1c.acme.fastploy.app", "token-1", 180_000);
        expect(mocks.removeValue).toHaveBeenCalledWith(computeDelegation, "token-1");

        const [{ data }] = mocks.certificate.update.mock.lastCall as [{ data: Record<string, unknown> }];
        expect(data).toMatchObject({
            status: "ISSUED",
            chain: CHAIN,
            fingerprint: createHash("sha256").update(CHAIN).digest("hex"),
            notAfter: new Date("2027-03-01T00:00:00Z"),
            renewAt: new Date("2027-01-30T00:00:00Z"),
            nextAttemptAt: new Date("2027-01-30T00:00:00Z"),
            issuedAt: NOW,
            failures: 0,
            lastError: null,
        });
        expect(CryptoUtils.decrypt(data.encryptedKey as string)).toBe("key pem");
        // The Compute's Servers take their new proxy document now.
        expect(mocks.signalNodeWork.mock.calls).toEqual([["server-1"], ["server-2"]]);
    });

    it("fails, without publishing anything, when the name does not reach the delegation, and waits to retry", async () => {
        mocks.waitForDelegation.mockRejectedValue(
            new Error("_acme-challenge.example.com must be a CNAME record pointing at 9e2a.acme.fastploy.app."),
        );
        mocks.order.mockImplementation(async (_account, order: AcmeOrder) => {
            await order.answer({ name: "example.com", value: "token-1" });
        });
        await certificateService.issue(row({ delegation: domainDelegation, failures: 2 }) as never, NOW);
        expect(mocks.publishValue).not.toHaveBeenCalled();
        expect(mocks.delegateCompute).not.toHaveBeenCalled();
        expect(mocks.certificate.update).toHaveBeenCalledWith({
            where: { id: "cert-1" },
            data: {
                status: "FAILED",
                lastError: "_acme-challenge.example.com must be a CNAME record pointing at 9e2a.acme.fastploy.app.",
                failedAt: NOW,
                failures: 3,
                nextAttemptAt: new Date(NOW.getTime() + 20 * 60_000),
            },
        });
    });

    it("makes the account's key on first use, and keeps the account's URL", async () => {
        mocks.acmeAccount.findUnique.mockResolvedValue(null);
        mocks.createAccountKey.mockResolvedValue("new key");
        mocks.acmeAccount.upsert.mockImplementation(async ({ create }) => ({ ...create, accountUrl: null }));
        mocks.order.mockResolvedValue({ chain: CHAIN, key: "key pem", accountUrl: "https://acme/acct/2" });
        vi.stubEnv("FP_ACME_DIRECTORY_URL", "https://pebble:14000/dir");
        vi.stubEnv("FP_ACME_EMAIL", "ops@fastploy.com");
        onTestFinished(() => {
            vi.unstubAllEnvs();
        });
        await certificateService.order(["*.acme.fastploy.app"], computeDelegation as never);
        expect(mocks.order.mock.lastCall?.[0]).toEqual({
            directoryUrl: "https://pebble:14000/dir",
            accountKey: "new key",
            accountUrl: null,
            email: "ops@fastploy.com",
        });
        expect(mocks.acmeAccount.update).toHaveBeenCalledWith({
            where: { directoryUrl: "https://pebble:14000/dir" },
            data: { accountUrl: "https://acme/acct/2" },
        });
    });
});

describe("the worker's pass", () => {
    it("lists every generation 2 Compute's certificates, then orders the ones due", async () => {
        mocks.compute.findMany.mockResolvedValue([{ id: "compute-1" }]);
        mocks.domain.findMany.mockResolvedValue([]);
        mocks.certificate.findMany
            .mockResolvedValueOnce([{ id: "cert-1", names: ["*.acme.fastploy.app"], delegationId: "del-compute" }])
            .mockResolvedValueOnce([row()]);
        mocks.order.mockResolvedValue({ chain: CHAIN, key: "key pem", accountUrl: "https://acme/acct/1" });
        await certificateService.reconcile(NOW);
        expect(mocks.certificate.findMany.mock.calls[1]?.[0]).toMatchObject({
            where: { computeId: { in: ["compute-1"] }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: NOW } }] },
            take: 10,
        });
        expect(mocks.certificate.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "ISSUED" }) }),
        );
    });

    it("issues the key of a certificate only once it has one", () => {
        expect(() => certificateService.keyOf({ encryptedKey: null })).toThrow("no key yet");
        expect(certificateService.keyOf({ encryptedKey: CryptoUtils.encrypt("pem") })).toBe("pem");
    });
});

describe("renewal and retries", () => {
    it("renews 30 days before expiry, or halfway through a short certificate", () => {
        const from = new Date("2026-12-01T00:00:00Z");
        expect(renewalOf(from, new Date("2027-03-01T00:00:00Z"))).toEqual(new Date("2027-01-30T00:00:00Z"));
        expect(renewalOf(from, new Date("2026-12-21T00:00:00Z"))).toEqual(new Date("2026-12-11T00:00:00Z"));
    });

    it("waits 5 minutes after a first failure, doubling to 6 hours", () => {
        const minutes = (failures: number) => (retryAfter(failures, NOW).getTime() - NOW.getTime()) / 60_000;
        expect([1, 2, 3, 7, 8, 20].map(minutes)).toEqual([5, 10, 20, 320, 360, 360]);
    });
});

describe("statusFor", () => {
    beforeEach(() => vi.clearAllMocks());

    it("reads the Compute's certificate that covers the hostname, its wildcard included", async () => {
        const notAfter = new Date("2027-03-01T00:00:00Z");
        const failedAt = new Date("2026-12-05T00:00:00Z");
        mocks.certificate.findMany.mockResolvedValue([
            { names: ["*.acme.fastploy.app"], chain: CHAIN, notAfter, failedAt: null, lastError: null },
            { names: ["a.b.example.com"], chain: null, notAfter: null, failedAt, lastError: "CAA forbids it" },
        ]);

        await expect(certificateService.statusFor("compute-1", "web.acme.fastploy.app")).resolves.toEqual({
            ready: true,
            expiresAt: notAfter,
            failedAt: null,
            error: null,
        });
        await expect(certificateService.statusFor("compute-1", "a.b.example.com")).resolves.toEqual({
            ready: false,
            expiresAt: null,
            failedAt,
            error: "CAA forbids it",
        });
        expect(mocks.certificate.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { computeId: "compute-1" } }),
        );
    });

    it("is not ready while no certificate covers the hostname yet", async () => {
        mocks.certificate.findMany.mockResolvedValue([]);
        await expect(certificateService.statusFor("compute-1", "shop.example.com")).resolves.toEqual({
            ready: false,
            expiresAt: null,
            failedAt: null,
            error: null,
        });
    });
});
