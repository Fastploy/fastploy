import { IconFileTextFilled as FileText } from "@tabler/icons-react";
import React from "react";
import EmptyState from "@/web/components/custom/empty-state";
import LogsStreamed from "@/web/components/custom/logs-streamed";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import type { LogSource } from "@/web/lib/hooks/use-replica-log-stream";

function describeReplicas(count: number) {
    if (count === 0) return "No Replica selected.";
    return count === 1 ? "Live output from this Replica." : `Live output from all ${count} Replicas, in time order.`;
}

/** The console full screen, reading the same Replicas as the one it opens from. */
export function LogsDialog({
    replicas,
    onOpenChange,
    children,
}: {
    replicas: readonly LogSource[];
    onOpenChange?: (open: boolean) => void;
    children: React.ReactNode;
}) {
    const [isOpen, setIsOpen] = React.useState(false);

    return (
        <Dialog
            open={isOpen}
            onOpenChange={(nextOpen) => {
                setIsOpen(nextOpen);
                onOpenChange?.(nextOpen);
            }}
        >
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent size="full" className="h-[calc(100dvh-4rem)]">
                <DialogHeader>
                    <DialogTitle>Logs</DialogTitle>
                    <DialogDescription>{describeReplicas(replicas.length)}</DialogDescription>
                </DialogHeader>

                <DialogBody className="flex min-h-0 flex-col">
                    {replicas.length > 0 ? (
                        <LogsStreamed replicas={replicas} fullHeight={true} />
                    ) : (
                        <EmptyState
                            icon={FileText}
                            title="No logs available"
                            description="This App has no running container to stream logs from yet."
                        />
                    )}
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}
