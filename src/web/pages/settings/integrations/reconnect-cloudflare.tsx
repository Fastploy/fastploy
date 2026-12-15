import { type CloudflareOptionalScope, reconnectToAllow } from "@/shared/model/cloudflare.model";
import { Button } from "@/web/components/ui/button";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { useCloudflareConnect } from "./integration-actions";

/**
 * What a feature needs from Cloudflare that the connection's grant left out, and the button that asks Cloudflare
 * again. Connecting the same login again replaces its connection, with the scopes chosen this time. Only admins
 * manage Integrations, so anyone else is told to ask one.
 */
export function ReconnectCloudflare({
    scopes,
    message = reconnectToAllow(...scopes),
    className,
}: {
    scopes: CloudflareOptionalScope[];
    /** Overrides the sentence, such as with one the API answered. */
    message?: string;
    className?: string;
}) {
    const { permissions } = usePermissions();
    return (
        <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-2", className)}>
            <p className="text-copy-13 text-muted-foreground">{message}</p>
            {permissions?.can.manageIntegrations && <ReconnectButton />}
            {permissions?.can.manageIntegrations === false && (
                <p className="text-copy-13 text-muted-foreground">Ask an admin to reconnect Cloudflare.</p>
            )}
        </div>
    );
}

/** Cloudflare's consent comes back to the page the button is on. */
function ReconnectButton() {
    const { connecting, connect } = useCloudflareConnect(window.location.pathname + window.location.search);
    return (
        <Button size="sm" variant="outline" onClick={Actions.handler(connect)} disabled={connecting}>
            {connecting ? "Opening Cloudflare…" : "Reconnect Cloudflare"}
        </Button>
    );
}
