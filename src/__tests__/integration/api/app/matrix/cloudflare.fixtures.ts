import type { cloudflareContracts } from "@/shared/contracts/app/cloudflare";
import type { Fixture, OrganizationIds } from "./matrix.utils";

export function cloudflareFixtures(ids: OrganizationIds) {
    return {
        setDomainStrictSsl: { params: { domainId: ids.domainId } },
        getAppCloudflareTraffic: { params: { appId: ids.appId }, query: { range: "24h" } },
    } satisfies Record<keyof typeof cloudflareContracts, Fixture>;
}
