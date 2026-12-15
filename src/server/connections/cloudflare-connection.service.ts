import { createHash, randomBytes } from "node:crypto";
import type { CloudflareConnection } from "@prisma/client";
import { getDomain } from "tldts";
import {
    CLOUDFLARE_OPTIONAL_SCOPES,
    type CloudflareConnectionItem,
    type CloudflareConnectionView,
    type CloudflareConnectOutcome,
    type CloudflareOptionalScope,
    reconnectToAllow,
} from "@/shared/model/cloudflare.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import cloudflareApiAdapter, { CloudflareApiError, type CloudflareZone } from "../adapters/cloudflare-api.adapter";
import cloudflareOAuthAdapter, {
    CloudflareGrantRevokedError,
    type CloudflareTokens,
} from "../adapters/cloudflare-oauth.adapter";
import dataAccess from "../adapters/db.client";
import { parentNames } from "../domains/domain-name.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { withLease } from "../utils/lease.utils";
import { requiredPublicOrigin } from "../utils/public-origin.utils";

const REQUEST_TTL_MS = 10 * 60_000;
/** An access token this close to expiry is refreshed first, so no request starts with one about to lapse. */
const REFRESH_MARGIN_MS = 60_000;

export class CloudflareConnectError extends ServiceException {
    constructor(readonly outcome: CloudflareConnectOutcome) {
        super(`Cloudflare connection ended with ${outcome}.`);
        this.name = CloudflareConnectError.name;
    }
}

/** The connection's grant lacks an optional scope the feature needs; reconnecting asks for it again. */
export class CloudflareScopeMissingError extends ServiceException {
    constructor(readonly scope: CloudflareOptionalScope) {
        super(reconnectToAllow(scope));
        this.name = CloudflareScopeMissingError.name;
    }
}

/** A domain no connection manages any more: its records stay in Cloudflare, and it shows them to keep by hand. */
const RELEASED = { cloudflareZoneId: null, cloudflareZoneName: null, cloudflareConnectionId: null };

const digest = (state: string) => createHash("sha256").update(state).digest("hex");

type ConnectionAccount = CloudflareConnectionItem["accounts"][number];

function accountColumns(accounts: ConnectionAccount[]) {
    return { accountIds: accounts.map(({ id }) => id), accountNames: accounts.map(({ name }) => name) };
}

/** An account Cloudflare never named here has an empty name. */
type RefusedConnection = { accounts: string[]; message: string; reconnect: boolean };

function storedAccounts({ accountIds, accountNames }: CloudflareConnection): ConnectionAccount[] {
    return accountIds.map((id, index) => ({ id, name: accountNames[index] ?? "" }));
}

/**
 * A revoked grant, or a token Cloudflare refuses, needs the connection made again. Anything else, such as an
 * outage, a timeout or a rate limit, passes: the grant still stands, so nobody should reconnect for it.
 */
function connectionProblem(error: unknown): Pick<CloudflareConnectionItem, "problem" | "reconnect"> {
    if (error instanceof CloudflareGrantRevokedError) return { problem: error.message, reconnect: true };
    if (error instanceof CloudflareApiError && [401, 403].includes(error.status))
        return { problem: "Cloudflare no longer accepts this connection. Connect Cloudflare again.", reconnect: true };
    const detail = error instanceof Error ? ` (${error.message})` : "";
    return {
        problem: `Cloudflare did not answer just now${detail}. The connection still stands; reload the page to check again.`,
        reconnect: false,
    };
}

/**
 * One OAuth grant per Cloudflare login. Refreshes take a row lock because Cloudflare rotates refresh tokens, and two
 * refreshes with the same one would end the grant.
 */
class CloudflareConnectionService {
    /** Refreshes in flight in this process, so concurrent callers wait for one instead of racing. */
    private readonly refreshing = new Map<string, Promise<string>>();

    isAvailable(): boolean {
        return cloudflareOAuthAdapter.isConfigured();
    }

    async getView(organizationId: string): Promise<CloudflareConnectionView> {
        const connections = await dataAccess.client.cloudflareConnection.findMany({
            where: { organizationId },
            include: {
                connectedBy: { select: { name: true, email: true } },
                domains: { select: { name: true }, orderBy: { name: "asc" } },
            },
            orderBy: { createdAt: "asc" },
        });
        return {
            available: this.isAvailable(),
            connections: await Promise.all(connections.map((connection) => this.connectionView(connection))),
        };
    }

    /** `returnPath`: where the callback sends the person once connected, Integrations without one. */
    async startConnect(session: UserSession, returnPath?: string): Promise<string> {
        const state = randomBytes(32).toString("base64url");
        const { verifier, challenge } = cloudflareOAuthAdapter.pkce();
        const now = Date.now();
        await dataAccess.client.cloudflareConnectRequest.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
        await dataAccess.client.cloudflareConnectRequest.create({
            data: {
                stateDigest: digest(state),
                organizationId: session.organizationId,
                userId: session.userId,
                encryptedCodeVerifier: CryptoUtils.encrypt(verifier),
                returnPath,
                expiresAt: new Date(now + REQUEST_TTL_MS),
            },
        });
        return cloudflareOAuthAdapter.authorizeUrl({ state, challenge, redirectUri: this.redirectUri() });
    }

    /**
     * The state must be this user's, in their active Organization, unused and unexpired; it is used up before the code
     * is exchanged. A grant sharing an account with an existing connection is the same login and replaces it. Answers
     * the path the connect started from, if it named one.
     */
    async completeConnect(
        session: UserSession,
        input: { state: string; code: string },
    ): Promise<{ returnPath: string | null }> {
        const request = await dataAccess.client.cloudflareConnectRequest.findUnique({
            where: { stateDigest: digest(input.state) },
        });
        if (request?.userId !== session.userId || request.organizationId !== session.organizationId) {
            throw new CloudflareConnectError("invalid");
        }
        if (request.consumedAt) throw new CloudflareConnectError("used");
        if (request.expiresAt <= new Date()) throw new CloudflareConnectError("expired");
        const now = new Date();
        const consumed = await dataAccess.client.cloudflareConnectRequest.updateMany({
            where: { id: request.id, consumedAt: null, expiresAt: { gt: now } },
            data: { consumedAt: now },
        });
        if (consumed.count !== 1) throw new CloudflareConnectError("used");
        const [{ tokens, accounts }, existing] = await Promise.all([
            this.exchange(input.code, request.encryptedCodeVerifier),
            dataAccess.client.cloudflareConnection.findMany({ where: { organizationId: session.organizationId } }),
        ]);
        const columns = accountColumns(accounts);
        const { accountIds } = columns;
        const granted = new Set(accountIds);
        const previous = existing.find((connection) => connection.accountIds.some((id) => granted.has(id)));
        const data = { ...this.tokenData(tokens), ...columns, connectedByUserId: session.userId, lastError: null };
        const { returnPath } = request;
        if (!previous) {
            await dataAccess.client.cloudflareConnection.create({
                data: { organizationId: session.organizationId, ...data },
            });
            return { returnPath };
        }
        await dataAccess.client.cloudflareConnection.update({ where: { id: previous.id }, data });
        // The login's earlier grant should not stay authorized in Cloudflare.
        await this.revokeQuietly(previous);
        if (previous.accountIds.every((id) => granted.has(id))) return { returnPath };
        // The connection stands either way; a domain left attached reports Cloudflare's refusal when it syncs.
        await this.zoneIdsIn(tokens.accessToken, accountIds)
            .then((kept) =>
                dataAccess.client.domain.updateMany({
                    where: { cloudflareConnectionId: previous.id, cloudflareZoneId: { notIn: kept } },
                    data: RELEASED,
                }),
            )
            .catch((error) =>
                console.warn("[Cloudflare] Domains not released.", error instanceof Error ? error.message : error),
            );
        return { returnPath };
    }

    /** Domains whose records it wrote keep them, to maintain by hand from now on. */
    async disconnect(organizationId: string, connectionId: string): Promise<void> {
        await this.remove(await this.owned(organizationId, connectionId));
    }

    /**
     * Cloudflare cannot take one account out of a grant, so the connection keeps its grant for the others.
     * Disconnecting the last account disconnects the connection.
     */
    async disconnectAccount(organizationId: string, connectionId: string, accountId: string): Promise<void> {
        const connection = await this.owned(organizationId, connectionId);
        if (!connection.accountIds.includes(accountId))
            throw new ServiceException("That Cloudflare account is not connected.");
        const remaining = accountColumns(storedAccounts(connection).filter(({ id }) => id !== accountId));
        if (remaining.accountIds.length === 0) return this.remove(connection);
        const kept = await this.zoneIdsIn(await this.accessToken(connection.id), remaining.accountIds);
        await dataAccess.client.$transaction([
            dataAccess.client.domain.updateMany({
                where: { cloudflareConnectionId: connection.id, cloudflareZoneId: { notIn: kept } },
                data: RELEASED,
            }),
            dataAccess.client.cloudflareConnection.update({ where: { id: connection.id }, data: remaining }),
        ]);
    }

    /**
     * How the dashboard offers Cloudflare for a domain whose records are kept by hand: connect it, or add the account
     * that holds the domain beside those connected. Nothing on a platform without Cloudflare.
     */
    async offer(organizationId: string): Promise<"connect" | "add" | null> {
        if (!this.isAvailable()) return null;
        return (await this.usable(organizationId)).length > 0 ? "add" : "connect";
    }

    async accountToken(organizationId: string, accountId: string, prefer?: CloudflareOptionalScope): Promise<string> {
        return this.accessToken((await this.accountConnection(organizationId, accountId, prefer)).id);
    }

    /**
     * The usable connection that reaches the account, with the scopes its grant holds. When two logins reach it, one
     * whose grant holds `prefer` comes first.
     */
    async accountConnection(
        organizationId: string,
        accountId: string,
        prefer?: CloudflareOptionalScope,
    ): Promise<{ id: string; scopes: string[] }> {
        const reaching = (await this.usable(organizationId)).filter(({ accountIds }) => accountIds.includes(accountId));
        const connection = reaching.find(({ scopes }) => prefer && scopes.includes(prefer)) ?? reaching[0];
        if (!connection) throw new ServiceException("Your Cloudflare connections do not reach that account.");
        return { id: connection.id, scopes: connection.scopes };
    }

    /** The access token, once the grant holds `scope`; a `CloudflareScopeMissingError` otherwise. */
    async scopedToken(connectionId: string, scope: CloudflareOptionalScope): Promise<string> {
        const connection = await dataAccess.client.cloudflareConnection.findUnique({
            where: { id: connectionId },
            select: { scopes: true },
        });
        if (connection && !connection.scopes.includes(scope)) throw new CloudflareScopeMissingError(scope);
        return this.accessToken(connectionId);
    }

    /**
     * The domain's own zone, or a parent's up to the registrable domain, in the first connection that has one in an
     * account it uses.
     */
    async zoneFor(
        organizationId: string,
        domainName: string,
    ): Promise<{ zone: CloudflareZone; connectionId: string } | undefined> {
        const registrable = getDomain(domainName, { allowPrivateDomains: true }) ?? domainName;
        const candidates = parentNames(domainName);
        const searched = candidates.slice(0, candidates.indexOf(registrable) + 1 || undefined);
        for (const connection of await this.usable(organizationId)) {
            const token = await this.accessToken(connection.id);
            for (const candidate of searched) {
                const zone = await cloudflareApiAdapter.zone(token, candidate);
                if (zone && connection.accountIds.includes(zone.account.id))
                    return { zone, connectionId: connection.id };
            }
        }
        return undefined;
    }

    /**
     * Every zone Cloudflare serves in the accounts the Organization's connections use, each once with the connection
     * that reaches it. A connection Cloudflare refuses, or that fails to answer, is skipped and named in `refused`.
     */
    async zones(
        organizationId: string,
    ): Promise<{ zones: (CloudflareZone & { connectionId: string })[]; refused: RefusedConnection[] }> {
        const zones = new Map<string, CloudflareZone & { connectionId: string }>();
        const refused: RefusedConnection[] = [];
        const connections = await dataAccess.client.cloudflareConnection.findMany({
            where: { organizationId },
            orderBy: { createdAt: "asc" },
        });
        for (const connection of connections) {
            const accounts = new Set(connection.accountIds);
            const named = storedAccounts(connection).map(({ id, name }) => name || id);
            if (connection.lastError) {
                refused.push({ accounts: named, message: connection.lastError, reconnect: true });
                continue;
            }
            let reached: CloudflareZone[];
            try {
                reached = await cloudflareApiAdapter.zones(await this.accessToken(connection.id), { active: true });
            } catch (error) {
                const { problem, reconnect } = connectionProblem(error);
                refused.push({ accounts: named, message: problem ?? "Cloudflare did not answer just now.", reconnect });
                continue;
            }
            for (const zone of reached) {
                const name = zone.name.toLowerCase();
                if (accounts.has(zone.account.id) && !zones.has(name))
                    zones.set(name, { ...zone, name, connectionId: connection.id });
            }
        }
        return { zones: [...zones.values()].sort((a, b) => a.name.localeCompare(b.name)), refused };
    }

    async accessToken(connectionId: string): Promise<string> {
        const connection = await dataAccess.client.cloudflareConnection.findUnique({ where: { id: connectionId } });
        if (!connection) throw new ServiceException("Connect Cloudflare on the Integrations page first.");
        if (connection.lastError) throw new ServiceException(connection.lastError);
        if (connection.accessTokenExpiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS) {
            return CryptoUtils.decrypt(connection.encryptedAccessToken);
        }
        const running = this.refreshing.get(connectionId);
        if (running) return running;
        const refresh = this.refresh(connectionId).finally(() => this.refreshing.delete(connectionId));
        this.refreshing.set(connectionId, refresh);
        return refresh;
    }

    /**
     * Lost accounts are dropped from the row, so account lookups need no request; names are kept so a refused
     * connection still names the login to connect again.
     */
    private async connectionView(
        connection: CloudflareConnection & {
            connectedBy: { name: string; email: string } | null;
            domains: { name: string }[];
        },
    ): Promise<CloudflareConnectionItem> {
        const view = {
            id: connection.id,
            accounts: storedAccounts(connection),
            domains: connection.domains.map(({ name }) => name),
            connectedBy: connection.connectedBy?.name || connection.connectedBy?.email || null,
            connectedAt: connection.createdAt.toISOString(),
            problem: connection.lastError,
            reconnect: Boolean(connection.lastError),
            missingScopes: CLOUDFLARE_OPTIONAL_SCOPES.filter((scope) => !connection.scopes.includes(scope)),
            scopesUnknown: connection.scopes.length === 0,
        };
        if (connection.lastError) return view;
        try {
            const reached = await cloudflareApiAdapter.accounts(await this.accessToken(connection.id));
            const used = new Set(connection.accountIds);
            const accounts = reached.filter(({ id }) => used.has(id));
            const columns = accountColumns(accounts);
            if (JSON.stringify(columns) !== JSON.stringify(accountColumns(view.accounts))) {
                await dataAccess.client.cloudflareConnection.update({ where: { id: connection.id }, data: columns });
            }
            return { ...view, accounts };
        } catch (error) {
            return { ...view, ...connectionProblem(error) };
        }
    }

    private async exchange(code: string, encryptedVerifier: string) {
        try {
            const tokens = await cloudflareOAuthAdapter.exchangeCode({
                code,
                verifier: CryptoUtils.decrypt(encryptedVerifier),
                redirectUri: this.redirectUri(),
            });
            // Every optional feature then asks to reconnect; the Integrations card says why.
            if (tokens.scopes.length === 0)
                console.warn("[Cloudflare] The code exchange did not say which scopes were granted; none are assumed.");
            return { tokens, accounts: await cloudflareApiAdapter.accounts(tokens.accessToken) };
        } catch (error) {
            console.warn("[Cloudflare] Code exchange failed.", error instanceof Error ? error.message : error);
            throw new CloudflareConnectError("failed");
        }
    }

    private async owned(organizationId: string, connectionId: string): Promise<CloudflareConnection> {
        const connection = await dataAccess.client.cloudflareConnection.findFirst({
            where: { id: connectionId, organizationId },
        });
        if (!connection) throw new ServiceException("That Cloudflare connection does not exist.");
        return connection;
    }

    private async remove(connection: CloudflareConnection): Promise<void> {
        await this.revokeQuietly(connection);
        await dataAccess.client.$transaction([
            dataAccess.client.domain.updateMany({ where: { cloudflareConnectionId: connection.id }, data: RELEASED }),
            dataAccess.client.cloudflareConnection.delete({ where: { id: connection.id } }),
        ]);
    }

    private async zoneIdsIn(token: string, accountIds: string[]): Promise<string[]> {
        const [zones, accounts] = [await cloudflareApiAdapter.zones(token), new Set(accountIds)];
        return zones.filter(({ account }) => accounts.has(account.id)).map(({ id }) => id);
    }

    private usable(organizationId: string) {
        return dataAccess.client.cloudflareConnection.findMany({
            where: { organizationId, lastError: null },
            orderBy: { createdAt: "asc" },
        });
    }

    /**
     * Re-reads the row under the lease so a refresh another process just finished is reused: two refreshes at once
     * would leave one with a used token. No transaction stays open while Cloudflare answers.
     */
    private async refresh(connectionId: string): Promise<string> {
        return withLease(`fastploy:cloudflare-refresh:${connectionId}`, async (lease) => {
            const connection = await dataAccess.client.cloudflareConnection.findUniqueOrThrow({
                where: { id: connectionId },
            });
            if (connection.lastError) throw new ServiceException(connection.lastError);
            if (connection.accessTokenExpiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS) {
                return CryptoUtils.decrypt(connection.encryptedAccessToken);
            }
            try {
                const tokens = await cloudflareOAuthAdapter.refresh(
                    CryptoUtils.decrypt(connection.encryptedRefreshToken),
                );
                // A refresh answer without `scope` keeps the scopes the grant was made with.
                const scopes = tokens.scopes.length > 0 ? tokens.scopes : connection.scopes;
                await lease.fenced((tx) =>
                    tx.cloudflareConnection.update({
                        where: { id: connection.id },
                        data: this.tokenData({ ...tokens, scopes }),
                    }),
                );
                return tokens.accessToken;
            } catch (error) {
                if (error instanceof CloudflareGrantRevokedError) {
                    await lease.fenced((tx) =>
                        tx.cloudflareConnection.update({
                            where: { id: connection.id },
                            data: { lastError: error.message },
                        }),
                    );
                }
                throw error;
            }
        });
    }

    private tokenData(tokens: CloudflareTokens) {
        return {
            encryptedAccessToken: CryptoUtils.encrypt(tokens.accessToken),
            accessTokenExpiresAt: tokens.expiresAt,
            encryptedRefreshToken: CryptoUtils.encrypt(tokens.refreshToken),
            scopes: tokens.scopes,
        };
    }

    private async revokeQuietly(connection: CloudflareConnection) {
        await cloudflareOAuthAdapter
            .revoke(CryptoUtils.decrypt(connection.encryptedRefreshToken))
            .catch((error) =>
                console.warn("[Cloudflare] Grant not revoked.", error instanceof Error ? error.message : error),
            );
    }

    private redirectUri() {
        return `${requiredPublicOrigin()}/api/integrations/cloudflare/callback`;
    }
}

const cloudflareConnectionService = new CloudflareConnectionService();
export default cloudflareConnectionService;
