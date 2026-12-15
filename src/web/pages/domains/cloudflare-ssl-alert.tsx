import { appContracts } from "@/shared/contracts/app";
import type { DomainRow } from "@/shared/contracts/app/domains";
import { cloudflareSslMessage } from "@/shared/model/app-domain.model";
import { LearnMore } from "@/web/components/custom/learn-more";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { ReconnectCloudflare } from "@/web/pages/settings/integrations/reconnect-cloudflare";

/**
 * A proxied zone whose SSL/TLS mode is Off or Flexible, and the fix: Fastploy sets Full (strict) once the person
 * confirms, since the setting covers every hostname in the zone, or asks to reconnect Cloudflare for the scope.
 */
export function CloudflareSslAlert({ domain, mode }: { domain: DomainRow; mode: "off" | "flexible" }) {
    return (
        <Alert variant="warning">
            <AlertDescription className="space-y-3">
                <p>
                    {cloudflareSslMessage(mode)} <LearnMore href="/docs/domains" />
                </p>
                {domain.cloudflare?.sslWritable ? (
                    <FixSslButton domain={domain} />
                ) : (
                    <ReconnectCloudflare scopes={["zone-settings.write"]} />
                )}
            </AlertDescription>
        </Alert>
    );
}

function FixSslButton({ domain }: { domain: DomainRow }) {
    const setStrict = useApiMutation(appContracts.setDomainStrictSsl, { problems: "caller" });
    const fix = async () => {
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: "Set SSL/TLS to Full (strict)?",
            description: `Cloudflare then reaches your Servers over HTTPS and checks their certificates. The setting covers every hostname in the Cloudflare zone of ${domain.name}, including any Fastploy does not serve: one whose server has no valid certificate stops working until it has one. A zone on Automatic SSL/TLS is switched to choosing its mode by hand first, so Cloudflare keeps Full (strict).`,
            okButton: "Set Full (strict)",
        });
        if (confirmed)
            await Toast.fromMutation(
                () => setStrict.mutateAsync({ params: { domainId: domain.id } }),
                "Cloudflare SSL/TLS set to Full (strict)",
                "Setting SSL/TLS in Cloudflare…",
            );
    };
    return (
        <Button size="sm" variant="outline" onClick={Actions.handler(fix)} disabled={setStrict.isPending}>
            Fix it for me
        </Button>
    );
}
