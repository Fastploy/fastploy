import React from "react";
import type { ApiClient } from "@/shared/api/client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { DOWNLOAD_OFFER_MS } from "@/shared/contracts/app/app-storage";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { useApiContext } from "@/web/lib/api/api-provider";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

const ASK_EVERY_MS = 1_000;
/** A deploy of Fastploy itself, or a phone between networks, keeps it from answering for some seconds. */
const UNANSWERED_LIMIT = 30;

const hrefOf = (ticket: string) => `/api/volume-data-download?ticket=${encodeURIComponent(ticket)}`;

/** Resolves once the file is whole; a preparation that failed rejects with its own words. */
async function prepared(client: ApiClient, ticket: string, onReceived: (bytes: number) => void) {
    let unanswered = 0;
    for (;;) {
        try {
            const progress = await client.call(appContracts.getPreparedDownload, { query: { ticket } });
            unanswered = 0;
            if (progress.state === "READY") return;
            if (progress.state === "FAILED") throw new ApiProblem(409, { detail: progress.error ?? undefined });
            onReceived(progress.receivedBytes);
        } catch (error) {
            const refused = error instanceof ApiProblem && error.status < 500;
            if (refused || ++unanswered >= UNANSWERED_LIMIT) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, ASK_EVERY_MS));
    }
}

/**
 * Reading the files takes the Server longer than a proxy holds a request open, so `request` only starts it and short
 * requests follow it. It also takes longer than browsers let a page open something by itself after a click, so the
 * finished file waits behind `href`, a link the person clicks.
 */
export function usePreparedDownload(request: () => Promise<{ ticket: string }>, loadingMessage: string) {
    const { client } = useApiContext();
    const [preparing, setPreparing] = React.useState(false);
    const [receivedBytes, setReceivedBytes] = React.useState(0);
    const [ticket, setTicket] = React.useState<string>();
    React.useEffect(() => {
        if (!ticket) return;
        const expiry = setTimeout(() => setTicket(undefined), DOWNLOAD_OFFER_MS);
        return () => clearTimeout(expiry);
    }, [ticket]);

    const prepare = Actions.handler(async () => {
        setPreparing(true);
        setReceivedBytes(0);
        const run = async () => {
            const started = await request();
            await prepared(client, started.ticket, setReceivedBytes);
            return started;
        };
        const result = await Toast.fromMutation(run, "Download ready", loadingMessage, {
            // Also for someone who went to another page meanwhile.
            action: (ready) => ({ label: "Save file", onClick: () => window.open(hrefOf(ready.ticket), "_blank") }),
        });
        setPreparing(false);
        setTicket(result?.ticket);
    });
    return {
        prepare,
        preparing,
        /** What arrived so far, such as "85 MB"; none before the first bytes. */
        received: receivedBytes > 0 ? SizeConverter.convertBytesToReadableSize(receivedBytes, 0) : undefined,
        href: ticket && hrefOf(ticket),
    };
}
