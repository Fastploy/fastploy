import { IconBan, IconChartBar, IconCloudLock, IconWorld } from "@tabler/icons-react";
import type { SettingsSectionItem } from "@/web/components/custom/settings-sections";
import BlockedActivity from "./blocked-activity";
import BlockedAddresses from "./blocked-addresses";
import CloudflareOnly from "./cloudflare-only";
import CountryBlocking from "./country-blocking";
import { TrafficBlockingSection } from "./security-queries";

/** The Security tab's blocking sections. Every one applies to every Server, and only while a lockdown is on. */
export function trafficBlockingSections(computeId: string): SettingsSectionItem[] {
    return [
        {
            id: "blocked-countries",
            title: "Blocked countries",
            description: "Visitors from these countries reach no website, database or exposed port on any Server.",
            icon: <IconWorld />,
            content: (
                <TrafficBlockingSection computeId={computeId}>
                    {(view) => <CountryBlocking computeId={computeId} view={view} />}
                </TrafficBlockingSection>
            ),
        },
        {
            id: "blocked-addresses",
            title: "Blocked addresses",
            description: "Addresses and ranges every Server turns away.",
            icon: <IconBan />,
            content: (
                <TrafficBlockingSection computeId={computeId}>
                    {(view) => <BlockedAddresses computeId={computeId} view={view} />}
                </TrafficBlockingSection>
            ),
        },
        {
            id: "cloudflare-only",
            title: "Cloudflare only",
            description: "Web traffic only through Cloudflare's proxy.",
            icon: <IconCloudLock />,
            content: (
                <TrafficBlockingSection computeId={computeId}>
                    {(view) => <CloudflareOnly computeId={computeId} view={view} />}
                </TrafficBlockingSection>
            ),
        },
        {
            id: "blocked-attempts",
            title: "Blocked attempts",
            description: "Where blocked traffic came from.",
            icon: <IconChartBar />,
            content: (
                <TrafficBlockingSection computeId={computeId}>
                    {(view) => <BlockedActivity view={view} />}
                </TrafficBlockingSection>
            ),
        },
    ];
}
