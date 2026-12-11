import React from "react";
import { DOWNLOAD_TICKET_MS } from "@/shared/contracts/app/app-storage";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

/**
 * Reading the files takes the Server longer than browsers let a page open something by itself after a click, so the
 * finished file waits behind `href`, a link the person clicks, until its ticket expires.
 */
export function usePreparedDownload(request: () => Promise<{ ticket: string }>, loadingMessage: string) {
    const [preparing, setPreparing] = React.useState(false);
    const [ticket, setTicket] = React.useState<string>();
    React.useEffect(() => {
        if (!ticket) return;
        const expiry = setTimeout(() => setTicket(undefined), DOWNLOAD_TICKET_MS);
        return () => clearTimeout(expiry);
    }, [ticket]);

    const prepare = Actions.handler(async () => {
        setPreparing(true);
        const result = await Toast.fromMutation(request, "Download ready", loadingMessage);
        setPreparing(false);
        setTicket(result?.ticket);
    });
    return {
        prepare,
        preparing,
        href: ticket && `/api/volume-data-download?ticket=${encodeURIComponent(ticket)}`,
    };
}
