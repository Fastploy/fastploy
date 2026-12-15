import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { cloudflareTrafficZodModel, METRIC_RANGE_KEYS, type MetricRange } from "@/shared/model/metrics.model";
import { appParams, readApp } from "../app-resource";

/** What Fastploy does in a Cloudflare zone besides its DNS records: the SSL/TLS mode, and traffic analytics. */
export const cloudflareContracts = {
    setDomainStrictSsl: defineContract({
        surface: "app",
        method: "POST",
        path: "/domains/:domainId/cloudflare-ssl",
        summary: "Set the SSL/TLS mode of a Domain's Cloudflare zone to Full (strict), for every hostname in the zone",
        params: z.object({ domainId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "domain", param: "domainId", level: "write" },
        invalidates: () => [["app", "domains"]],
        activity: {
            action: "domain.cloudflareSsl",
            target: (input) => ({ type: "domain", id: input.params?.domainId ?? "" }),
            summary: () => "Set a Cloudflare zone's SSL/TLS mode to Full (strict)",
        },
    }),
    getAppCloudflareTraffic: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/cloudflare-traffic",
        summary:
            "Cloudflare's requests, cached requests and blocked requests for an App's proxied hostnames over a range",
        params: appParams,
        query: z.object({ range: z.enum(METRIC_RANGE_KEYS as [MetricRange, ...MetricRange[]]) }),
        response: cloudflareTrafficZodModel,
        access: readApp,
    }),
};
