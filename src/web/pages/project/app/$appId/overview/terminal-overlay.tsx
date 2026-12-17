import { IconTerminal2Filled as TerminalSquare } from "@tabler/icons-react";
import React, { lazy, Suspense } from "react";
import type { TerminalSetupInfoModel } from "@/shared/model/terminal-setup-info.model";
import EmptyState from "@/web/components/custom/empty-state";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import FullLoadingSpinner from "@/web/components/ui/full-loading-spinner";

const TerminalStreamed = lazy(() => import("./terminal-streamed"));

export function TerminalDialog({
    terminalInfo,
    children,
}: {
    terminalInfo: TerminalSetupInfoModel;
    children: React.ReactNode;
}) {
    const [isOpen, setIsOpen] = React.useState(false);

    return (
        <Dialog
            open={isOpen}
            onOpenChange={(isO) => {
                setIsOpen(isO);
            }}
        >
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent size="full" className="h-[min(85dvh,820px)]">
                <DialogHeader>
                    <DialogTitle>Terminal</DialogTitle>
                    <DialogDescription>A shell in this App's running Replica.</DialogDescription>
                </DialogHeader>
                <DialogBody className="flex min-h-0 flex-col">
                    {terminalInfo ? (
                        <Suspense fallback={<FullLoadingSpinner />}>
                            <TerminalStreamed terminalInfo={terminalInfo} />
                        </Suspense>
                    ) : (
                        <EmptyState icon={TerminalSquare} title="No running Replica" />
                    )}
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}
