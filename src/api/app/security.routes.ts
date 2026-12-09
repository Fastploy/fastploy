import { bind } from "@/api/bind";
import securityActivityService from "@/server/compute/security-activity.service";
import { describeFirewallRule, describeLockdown, describeRemovedRule } from "@/server/compute/security-activity.utils";
import { auditSecurityChange } from "@/server/compute/security-change.utils";
import securityPolicyService from "@/server/compute/security-policy.service";
import serverAccessService from "@/server/compute/server-access.service";
import serverSecurityService from "@/server/compute/server-security.service";
import serverTerminalService from "@/server/compute/server-terminal.service";
import trafficBlockingService from "@/server/compute/traffic-blocking.service";
import { clientAddress } from "@/server/utils/client-address.utils";
import { securityContracts as contracts } from "@/shared/contracts/app/security";
import { visitorFirewallSource } from "@/shared/model/compute-lockdown.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { shortFingerprint } from "@/shared/utils/server-access.utils";

/** The visitor's country from Cloudflare's header; XX is unknown and T1 is Tor, neither a country. */
function viewerCountry(headers: Headers) {
    const country = headers.get("cf-ipcountry")?.toUpperCase() ?? null;
    return country && /^[A-Z]{2}$/.test(country) && country !== "XX" && country !== "T1" ? country : null;
}

export const securityRoutes = [
    bind(contracts.getComputeSecurity, async ({ resolved: { compute } }) => {
        const [security, lockdown, terminal, access] = await Promise.all([
            serverSecurityService.getComputeSecurity(compute.id),
            securityPolicyService.getView(compute.id),
            serverTerminalService.getView(compute.id),
            serverAccessService.getView(compute.id),
        ]);
        return { security, lockdown, terminal, access };
    }),
    bind(contracts.listComputeSecurityActivity, async ({ resolved: { compute } }) => {
        const activity = await securityActivityService.list(compute.id);
        // The tab shows what happened and who did it; the details are for the REST API.
        return activity.map(({ details: _details, ...entry }) => entry);
    }),
    bind(contracts.getTrafficBlocking, ({ request, resolved: { compute } }) =>
        trafficBlockingService.getView(compute.id, {
            address: clientAddress(request) ?? null,
            country: viewerCountry(request.headers),
        }),
    ),
    // cf-connecting-ip in production, as Better Auth reads it.
    bind(contracts.getMyAddress, async ({ request }) => {
        const address = visitorFirewallSource(clientAddress(request));
        if (!address) throw new ServiceException("Fastploy can't see your address. Enter it yourself.");
        return { address };
    }),
    bind(contracts.requestSecurityCheck, async ({ resolved: { compute } }) => {
        await serverSecurityService.requestCheck(compute.id);
        return undefined;
    }),
    bind(contracts.saveLockdown, async ({ identity, body: { lockdown }, resolved: { compute } }) => {
        await securityPolicyService.setLockdown(compute.id, lockdown);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.lockdown.change",
            summary: describeLockdown(lockdown),
            metadata: { lockdown },
        });
        return undefined;
    }),
    bind(contracts.reapplyLockdown, async ({ identity, resolved: { compute } }) => {
        await securityPolicyService.reapply(compute.id);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.lockdown.reapply",
            summary: "Re-applied the lockdown and firewall",
            metadata: {},
        });
        return undefined;
    }),
    bind(contracts.addFirewallRule, async ({ identity, body: rule, resolved: { compute } }) => {
        const { expiresAt } = await securityPolicyService.addRule(compute.id, rule);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.firewall.add",
            summary: describeFirewallRule(rule),
            metadata: { ...rule, expiresAt },
        });
        return undefined;
    }),
    bind(contracts.removeFirewallRule, async ({ identity, body: { ruleId }, resolved: { compute } }) => {
        const rule = await securityPolicyService.deleteRule(compute.id, ruleId);
        const { node, ...opened } = rule;
        await auditSecurityChange(
            identity.session,
            compute.id,
            { action: "security.firewall.delete", summary: describeRemovedRule(rule), metadata: { ruleId, ...opened } },
            node ?? undefined,
        );
        return undefined;
    }),
    bind(contracts.saveBlockedCountries, async ({ identity, body: { countries }, resolved: { compute } }) => {
        await trafficBlockingService.setCountries(compute.id, countries);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.blocking.countries",
            summary: countries.length ? `Blocked visitors from ${countries.join(", ")}` : "Unblocked every country",
            metadata: { countries },
        });
        return undefined;
    }),
    bind(contracts.addBlockedAddress, async ({ identity, body: address, resolved: { compute } }) => {
        const blocked = await trafficBlockingService.addAddress(compute.id, address);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.blocking.address.add",
            summary: `Blocked ${blocked}`,
            metadata: address,
        });
        return undefined;
    }),
    bind(contracts.removeBlockedAddress, async ({ identity, body: { addressId }, resolved: { compute } }) => {
        const address = await trafficBlockingService.removeAddress(compute.id, addressId);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.blocking.address.remove",
            summary: `Unblocked ${address}`,
            metadata: { addressId },
        });
        return undefined;
    }),
    bind(contracts.saveCloudflareOnly, async ({ identity, body: { enabled, confirmed }, resolved: { compute } }) => {
        await trafficBlockingService.setCloudflareOnly(compute.id, enabled, confirmed);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.blocking.cloudflare-only",
            summary: enabled ? "Accepted web traffic only from Cloudflare" : "Opened web traffic to everyone",
            metadata: { enabled },
        });
        return undefined;
    }),
    bind(
        contracts.openServerTerminal,
        ({ identity, request, body: { serverId, reason, code }, resolved: { compute } }) =>
            serverTerminalService.open({
                computeId: compute.id,
                nodeId: serverId,
                reason,
                code,
                session: identity.session,
                requestHeaders: request.headers,
            }),
    ),
    bind(contracts.setServerTerminalEnabled, async ({ identity, body: { enabled }, resolved: { compute } }) => {
        await serverTerminalService.setEnabled(compute.id, enabled);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.terminal.enabled",
            summary: enabled ? "Turned the Server terminal on" : "Turned the Server terminal off",
            metadata: { enabled },
        });
        return undefined;
    }),
    bind(contracts.getServerTerminalRecording, async ({ body: { sessionId }, resolved: { compute } }) => ({
        recording: await serverTerminalService.getRecording(compute.id, sessionId),
    })),
    bind(contracts.removeSshKey, async ({ identity, request, body, resolved: { compute } }) => {
        const { removalId, server } = await serverAccessService.requestKeyRemoval({
            ...body,
            computeId: compute.id,
            session: identity.session,
            requestHeaders: request.headers,
        });
        await auditSecurityChange(
            identity.session,
            compute.id,
            {
                action: "security.ssh_key.remove",
                summary: `Asked to remove ${body.account}'s key ${shortFingerprint(body.fingerprint)}`,
                metadata: { removalId, account: body.account, fingerprint: body.fingerprint },
            },
            server,
        );
        return undefined;
    }),
];
