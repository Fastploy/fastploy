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

export function LogsDialog({
    replicaId,
    onOpenChange,
    children,
}: {
    replicaId: string;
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
                    <DialogDescription>
                        {replicaId ? "Live output from this Replica." : "No Replica selected."}
                    </DialogDescription>
                </DialogHeader>

                <DialogBody className="flex min-h-0 flex-col">
                    {replicaId ? (
                        <LogsStreamed replicaId={replicaId} fullHeight={true} />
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
