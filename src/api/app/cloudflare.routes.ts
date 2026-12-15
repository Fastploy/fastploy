import { bind } from "@/api/bind";
import cloudflareDomainService from "@/server/domains/cloudflare-domain.service";
import cloudflareTrafficService from "@/server/metrics/cloudflare-traffic.service";
import { cloudflareContracts as contracts } from "@/shared/contracts/app/cloudflare";

export const cloudflareRoutes = [
    bind(contracts.setDomainStrictSsl, async ({ resolved: { row } }) => {
        await cloudflareDomainService.setStrictSsl(row);
        return undefined;
    }),
    bind(contracts.getAppCloudflareTraffic, ({ params, query }) =>
        cloudflareTrafficService.forApp(params.appId, query.range),
    ),
];
