import { IconFileTextFilled as FileText } from "@tabler/icons-react";
import type { GlobalBuildJobModel } from "@/shared/model/global-build-job.model";
import BuildLogsStreamed from "@/web/components/custom/build-logs-streamed";
import EmptyState from "@/web/components/custom/empty-state";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";

export function BuildLogsDialog({ build, onClose }: { build?: GlobalBuildJobModel; onClose: () => void }) {
    const { formatDateTime } = useDateFormat();
    if (!build) return null;
    return (
        <Dialog open onOpenChange={onClose}>
            <DialogContent size="full" className="h-[min(85dvh,820px)]">
                <DialogHeader>
                    <DialogTitle>Build logs</DialogTitle>
                    <DialogDescription>
                        {build.orphaned ? "Deleted App" : build.appName} · started{" "}
                        <span className="font-mono tabular-nums">{formatDateTime(build.startTime)}</span>
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="flex min-h-0 flex-col">
                    {build.deploymentId ? (
                        <BuildLogsStreamed deploymentId={build.deploymentId} fullHeight />
                    ) : (
                        <EmptyState icon={FileText} title="Logs for this build are no longer available." />
                    )}
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}
