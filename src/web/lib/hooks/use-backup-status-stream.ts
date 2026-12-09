import { useEffect, useState } from "react";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";

/** Backup rows as the server reports them. A hidden tab closes the stream; showing it reopens it for fresh rows. */
export function useBackupStatusStream(initialRows: BackupPolicyRow[]) {
    const [rows, setRows] = useState(initialRows);

    // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- the returned cleanup closes whichever EventSource is open and removes the visibility listener, the only path that opens another
    useEffect(() => {
        let source: EventSource | undefined;
        const open = () => {
            source = new EventSource("/api/backup-status");
            source.onmessage = (event: MessageEvent<string>) => setRows(JSON.parse(event.data) as BackupPolicyRow[]);
        };
        const onVisibilityChange = () => {
            source?.close();
            source = undefined;
            if (!document.hidden) open();
        };
        if (!document.hidden) open();
        document.addEventListener("visibilitychange", onVisibilityChange);
        return () => {
            source?.close();
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, []);

    return rows;
}
