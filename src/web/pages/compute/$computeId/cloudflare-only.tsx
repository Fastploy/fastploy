import { securityContracts } from "@/shared/contracts/app/security";
import type { CloudflareOnlyImpact, TrafficBlockingView } from "@/shared/model/traffic-blocking.model";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import { Switch } from "@/web/components/ui/switch";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { SecuritySubHead } from "./security-layout";
import { useSecurityChange } from "./security-queries";

const LISTED = 5;

export default function CloudflareOnly({ computeId, view }: { computeId: string; view: TrafficBlockingView }) {
    const confirm = useConfirmDialog((state) => state.openConfirmDialog);
    const save = useSecurityChange(securityContracts.saveCloudflareOnly);
    const impact = view.cloudflareOnlyImpact;
    const cutOff = impact.generatedDomains.length > 0 || impact.unproxiedHostnames.length > 0;

    const change = async (enabled: boolean) => {
        if (enabled) {
            const confirmed = await confirm({
                title: "Accept web traffic only from Cloudflare?",
                description: <StopsWorking impact={impact} />,
                okButton: cutOff ? "Cut these off" : "Accept only Cloudflare",
            });
            if (!confirmed) return;
        }
        await save.run(
            { params: { computeId }, body: { enabled, confirmed: true } },
            enabled ? "Web traffic now comes only through Cloudflare" : "Web traffic open to everyone again",
        );
    };

    return (
        <>
            <SecuritySubHead
                title="Only Cloudflare"
                help="Ports 80 and 443 accept connections only from Cloudflare's edge, so nobody can skip Cloudflare's protection by connecting to a Server's address. Public databases and App TCP/UDP ports are not affected."
            />
            <div className="list-group">
                <div className="row">
                    <span className="mark sm" aria-hidden="true">
                        <CloudflareLogo alt="" className="cp-cf-mark" />
                    </span>
                    <label htmlFor={`cloudflare-only-${computeId}`} className="cp-cf-text">
                        <span>Only accept web traffic from Cloudflare</span>
                        <span className="cp-quiet">
                            {view.cloudflareOnly
                                ? "On: domains Cloudflare does not proxy do not answer."
                                : cutOff
                                  ? `${impact.generatedDomains.length + impact.unproxiedHostnames.length} domains would stop answering.`
                                  : "Anyone can reach ports 80 and 443 directly. Every domain on this Compute goes through Cloudflare."}
                        </span>
                    </label>
                    <Switch
                        id={`cloudflare-only-${computeId}`}
                        checked={view.cloudflareOnly}
                        disabled={save.pending}
                        onCheckedChange={Actions.handler(change)}
                        aria-label="Only accept web traffic from Cloudflare"
                    />
                </div>
            </div>
        </>
    );
}

/** Exactly what stops answering, since Cloudflare never proxies generated domains. */
function StopsWorking({ impact }: { impact: CloudflareOnlyImpact }) {
    const sample = (domains: string[]) =>
        domains.length > LISTED
            ? `${domains.slice(0, LISTED).join(", ")} and ${domains.length - LISTED} more`
            : domains.join(", ");
    return (
        <span className="block space-y-3">
            <span className="block">These stop answering:</span>
            <span className="block space-y-2">
                <span className="block">
                    Generated domains{impact.generatedDomains.length > 0 && `: ${sample(impact.generatedDomains)}`}.
                </span>
                {impact.environmentPreviews > 0 && (
                    <span className="block">
                        {impact.environmentPreviews} Environment{" "}
                        {impact.environmentPreviews === 1 ? "Preview" : "Previews"}, on generated domains.
                    </span>
                )}
                {impact.unproxiedHostnames.length > 0 && (
                    <span className="block">
                        Domains Cloudflare does not proxy: {sample(impact.unproxiedHostnames)}.
                    </span>
                )}
                <span className="block">
                    Certificates checked over HTTP for those domains; proxied domains keep renewing.
                </span>
            </span>
            <span className="block">Public databases and App TCP/UDP ports keep working.</span>
        </span>
    );
}
