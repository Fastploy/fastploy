import { IconKey, IconTerminal } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { VariableRequestStatusModel } from "@/shared/model/variable-request.model";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import CenteredPage from "@/web/components/custom/centered-page";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Card, CardContent } from "@/web/components/ui/card";
import { Skeleton } from "@/web/components/ui/skeleton";
import { useApiQuery } from "@/web/lib/api/use-api";
import { VariableRequestForm } from "./variable-request-form";

/** Where a person enters variable values someone, usually an agent, asked for. */
export default function VariableRequestPage({ requestId }: { requestId: string }) {
    const { data: request, isPending } = useApiQuery(appContracts.getVariableRequest, { params: { requestId } });
    return (
        <CenteredPage
            icon={IconKey}
            title="Set variables"
            description={request ? `Saved directly to ${request.destination}.` : undefined}
        >
            <Card className="w-full">
                <CardContent className="space-y-4 pt-6">
                    {isPending ? (
                        <Skeleton className="h-24 w-full" />
                    ) : !request ? (
                        <p className="text-copy-14 text-muted-foreground">Request not found.</p>
                    ) : !request.canWrite ? (
                        <p className="text-copy-14 text-muted-foreground">You don&apos;t have access to this.</p>
                    ) : (
                        <>
                            <RequestedBy by={request.requestedBy} status={request.status} />
                            {request.note && <p className="text-copy-14">{request.note}</p>}
                            <VariableRequestForm requestId={requestId} status={request.status} />
                        </>
                    )}
                </CardContent>
            </Card>
            <BreadcrumbSetter
                items={[
                    { name: "Projects", url: "/projects" },
                    ...(request ? [{ name: request.projectName }] : []),
                    { name: "Set variables" },
                ]}
            />
        </CenteredPage>
    );
}

/** Who asked, and until when the link takes values. */
function RequestedBy({ by, status }: { by: string | null; status: VariableRequestStatusModel }) {
    const open = !status.completedAt && !status.expired;
    if (!by && !open) return null;
    return (
        <p className="flex items-center gap-2 rounded-md border bg-surface-input px-3 py-2 text-copy-13 text-muted-foreground">
            <IconTerminal className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
                {by ? `${by} asks for these values.` : "Someone asks for these values."}
            </span>
            {open && (
                <span className="shrink-0 text-label-12">
                    Expires <RelativeTime at={status.expiresAt} />
                </span>
            )}
        </p>
    );
}
