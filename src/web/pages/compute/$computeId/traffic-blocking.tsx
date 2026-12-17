import { HelpHint } from "@/web/components/ui/help-hint";
import { cn } from "@/web/lib/utils/utils";
import BlockedAddresses from "./blocked-addresses";
import CloudflareOnly from "./cloudflare-only";
import CountryBlocking from "./country-blocking";
import { SecuritySection } from "./security-layout";
import { TrafficBlockingSection } from "./security-queries";
import { BlockingNotices } from "./traffic-blocking-parts";

/** The Security tab's blocking: what was blocked, countries, addresses and Only Cloudflare, on every Server. */
export default function TrafficBlocking({ computeId }: { computeId: string }) {
    return (
        <SecuritySection
            id="blocking"
            title="Blocking"
            actions={
                <span className="cp-quiet-term">
                    Never blocked
                    <HelpHint label="Never blocked">
                        This Compute's own Servers, private and loopback ranges, Cloudflare's edge (the proxy checks
                        those visitors), and the control plane, which runs the outside scan.
                    </HelpHint>
                </span>
            }
        >
            <TrafficBlockingSection computeId={computeId}>
                {(view) => (
                    <div className={cn(view.lockdownOff && "cp-is-off")}>
                        <BlockingNotices view={view} />
                        <CountryBlocking computeId={computeId} view={view} />
                        <BlockedAddresses computeId={computeId} view={view} />
                        <CloudflareOnly computeId={computeId} view={view} />
                    </div>
                )}
            </TrafficBlockingSection>
        </SecuritySection>
    );
}
