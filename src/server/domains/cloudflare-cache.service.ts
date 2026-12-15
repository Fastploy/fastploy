import cloudflareApiAdapter from "../adapters/cloudflare-api.adapter";
import dataAccess from "../adapters/db.client";
import cloudflareConnectionService, { CloudflareScopeMissingError } from "../connections/cloudflare-connection.service";
import { dlog } from "../deployments/deployment-logs.service";
import { proxiedZonesOf } from "./cloudflare-proxied.utils";

/** Cloudflare's limit on hostnames in one purge request, on every plan. */
const HOSTS_PER_PURGE = 100;

/** The rollout that finished, as the rollout service knows it. */
type FinishedRollout = { id: string; appId: string; deploymentId: string };

/**
 * After a deploy, Cloudflare's cache may still serve what the previous Deployment answered. Purging is best-effort:
 * the Deployment has succeeded either way, so each zone's outcome only goes to the Deployment's log. Free plans take 5
 * hostname purges a minute per account, so a zone gets one request per 100 hostnames and no retries.
 */
class CloudflareCacheService {
    /**
     * Purges after the first rollout of a Deployment, the one that put a new image or configuration live. A start or
     * restart rolls the same Deployment out again: what it serves has not changed, so the cache stays.
     */
    async afterRollout(rollout: FinishedRollout): Promise<void> {
        const earlier = await dataAccess.client.rollout.count({
            where: { deploymentId: rollout.deploymentId, id: { not: rollout.id } },
        });
        if (earlier === 0) await this.purgeApp(rollout.appId, rollout.deploymentId);
    }

    async purgeApp(appId: string, deploymentId: string): Promise<void> {
        for (const zone of await proxiedZonesOf(appId)) {
            let purged = 0;
            try {
                const token = await cloudflareConnectionService.scopedToken(zone.connectionId, "cache.purge");
                for (; purged < zone.hostnames.length; purged += HOSTS_PER_PURGE)
                    await cloudflareApiAdapter.purgeHosts(
                        token,
                        zone.zoneId,
                        zone.hostnames.slice(purged, purged + HOSTS_PER_PURGE),
                    );
                await dlog(deploymentId, `Purged Cloudflare's cache for ${zone.hostnames.join(", ")}.`);
            } catch (error) {
                // A connection without the permission chose not to purge; the Integrations page asks to reconnect.
                if (error instanceof CloudflareScopeMissingError) continue;
                await dlog(deploymentId, notPurged(zone.hostnames, purged, error));
            }
        }
    }
}

function notPurged(hostnames: string[], purged: number, error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    const left = hostnames.slice(purged).join(", ");
    if (purged === 0) return `[WARN] Cloudflare's cache for ${left} was not purged: ${reason}`;
    return `[WARN] Cloudflare's cache was purged for ${purged} of ${hostnames.length} hostnames, not for ${left}: ${reason}`;
}

const cloudflareCacheService = new CloudflareCacheService();
export default cloudflareCacheService;
