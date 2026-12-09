import crypto from "node:crypto";
import type { CliDeviceAuthorization } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import type { KeyRole } from "../utils/shared-authorization.utils";
import restApiKeyService from "./rest-api-key.service";

const LIFETIME_MS = 10 * 60 * 1000;
/** Seconds; polling faster answers `slow_down`. */
export const POLL_INTERVAL_SECONDS = 5;
const CLI_KEY_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
/** Letters that cannot be misread for each other or form words, as RFC 8628 suggests. */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

type DevicePollResult =
    | { status: "issued"; apiKey: string; organizationName: string; email: string }
    | { status: "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "invalid_grant" };

type DeviceApproval = { role: KeyRole; projectIds: string[] };

function hash(deviceCode: string) {
    return crypto.createHash("sha256").update(deviceCode).digest("hex");
}

function userCode() {
    const letters = Array.from(crypto.randomBytes(8), (byte) => USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length]);
    return `${letters.slice(0, 4).join("")}-${letters.slice(4).join("")}`;
}

export function normalizeUserCode(input: string) {
    const letters = input.toUpperCase().replace(/[^A-Z]/g, "");
    return letters.length === 8 ? `${letters.slice(0, 4)}-${letters.slice(4)}` : "";
}

/**
 * The CLI never sees a password: a person approves its code in the browser, where two-factor authentication applies as
 * usual.
 */
class CliDeviceAuthorizationService {
    async start(deviceName: string) {
        const deviceCode = crypto.randomBytes(32).toString("base64url");
        await dataAccess.client.cliDeviceAuthorization.deleteMany({ where: { expiresAt: { lt: new Date() } } });
        const authorization = await dataAccess.client.cliDeviceAuthorization.create({
            data: {
                deviceCodeHash: hash(deviceCode),
                userCode: userCode(),
                deviceName: deviceName.trim().slice(0, 64) || "a computer",
                expiresAt: new Date(Date.now() + LIFETIME_MS),
            },
        });
        return { deviceCode, userCode: authorization.userCode, expiresIn: LIFETIME_MS / 1000 };
    }

    async getPending(code: string) {
        const authorization = await dataAccess.client.cliDeviceAuthorization.findUnique({
            where: { userCode: normalizeUserCode(code) },
            select: { userCode: true, deviceName: true, status: true, expiresAt: true, createdAt: true },
        });
        if (authorization?.status !== "PENDING" || authorization.expiresAt < new Date()) return null;
        return authorization;
    }

    async approve(code: string, userId: string, organizationId: string, approval: DeviceApproval) {
        const projectIds = [...new Set(approval.projectIds)];
        const owned = await dataAccess.client.project.count({ where: { organizationId, id: { in: projectIds } } });
        if (owned !== projectIds.length) throw new ServiceException("Choose Projects of this Organization.");
        await this.decide(code, { status: "APPROVED", userId, organizationId, role: approval.role, projectIds });
    }

    async deny(code: string) {
        await this.decide(code, { status: "DENIED" });
    }

    private async decide(code: string, data: Partial<CliDeviceAuthorization>) {
        const { count } = await dataAccess.client.cliDeviceAuthorization.updateMany({
            where: { userCode: normalizeUserCode(code), status: "PENDING", expiresAt: { gt: new Date() } },
            data,
        });
        if (count === 0) throw new ServiceException("This code expired or was already used. Run fastploy login again.");
    }

    /** An approved request issues its key exactly once and is then removed. */
    async poll(deviceCode: string): Promise<DevicePollResult> {
        const authorization = await dataAccess.client.cliDeviceAuthorization.findUnique({
            where: { deviceCodeHash: hash(deviceCode) },
            include: { user: { select: { email: true } }, organization: { select: { name: true } } },
        });
        if (!authorization) return { status: "invalid_grant" };
        const now = new Date();
        if (authorization.expiresAt < now || authorization.status === "DENIED") {
            await dataAccess.client.cliDeviceAuthorization.delete({ where: { id: authorization.id } });
            return { status: authorization.status === "DENIED" ? "access_denied" : "expired_token" };
        }
        if (authorization.status === "PENDING") return this.pending(authorization.id, authorization.lastPolledAt, now);
        const { count } = await dataAccess.client.cliDeviceAuthorization.deleteMany({
            where: { id: authorization.id, status: "APPROVED" },
        });
        if (count === 0 || !authorization.userId || !authorization.organizationId || !authorization.user)
            return { status: "invalid_grant" };
        const apiKey = await restApiKeyService.createForCli(authorization.userId, authorization.organizationId, {
            name: `CLI on ${authorization.deviceName}`,
            expiresAt: new Date(now.getTime() + CLI_KEY_LIFETIME_MS),
            role: authorization.role as KeyRole,
            projectIds: authorization.projectIds,
        });
        return {
            status: "issued",
            apiKey,
            organizationName: authorization.organization?.name ?? "",
            email: authorization.user.email,
        };
    }

    private async pending(id: string, lastPolledAt: Date | null, now: Date): Promise<DevicePollResult> {
        await dataAccess.client.cliDeviceAuthorization.update({ where: { id }, data: { lastPolledAt: now } });
        const tooSoon = !!lastPolledAt && now.getTime() - lastPolledAt.getTime() < (POLL_INTERVAL_SECONDS - 1) * 1000;
        return { status: tooSoon ? "slow_down" : "authorization_pending" };
    }
}

const cliDeviceAuthorizationService = new CliDeviceAuthorizationService();
export default cliDeviceAuthorizationService;
