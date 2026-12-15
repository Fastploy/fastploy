import cloudflareApiAdapter from "../adapters/cloudflare-api.adapter";
import cloudflareConnectionService from "../connections/cloudflare-connection.service";
import { dlog } from "../deployments/deployment-logs.service";
import { proxiedZonesOf } from "./cloudflare-proxied.utils";

/** Cloudflare's limit on hostnames in one purge request, on every plan. */
const HOSTS_PER_PURGE = 100;

/**
 * After a rollout, Cloudflare's cache may still serve what the previous Deployment answered. Purging is best-effort:
 * the Deployment has succeeded either way, so each zone's outcome only goes to the Deployment's log. Free plans take 5
 * hostname purges a minute per account, so a zone gets one request per 100 hostnames and no retries.
 */
class CloudflareCacheService {
    async purgeApp(appId: string, deploymentId: string): Promise<void> {
        for (const zone of await proxiedZonesOf(appId)) {
            try {
                const token = await cloudflareConnectionService.scopedToken(zone.connectionId, "cache.purge");
                for (let start = 0; start < zone.hostnames.length; start += HOSTS_PER_PURGE)
                    await cloudflareApiAdapter.purgeHosts(
                        token,
                        zone.zoneId,
                        zone.hostnames.slice(start, start + HOSTS_PER_PURGE),
                    );
                await dlog(deploymentId, `Purged Cloudflare's cache for ${zone.hostnames.join(", ")}.`);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                await dlog(
                    deploymentId,
                    `[WARN] Cloudflare's cache for ${zone.hostnames.join(", ")} was not purged: ${reason}`,
                );
            }
        }
    }
}

const cloudflareCacheService = new CloudflareCacheService();
export default cloudflareCacheService;
