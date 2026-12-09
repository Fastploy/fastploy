import { IconKey } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import CenteredPage from "@/web/components/custom/centered-page";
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
                            {request.requestedBy && (
                                <p className="text-copy-14 text-muted-foreground">
                                    {request.requestedBy} asks for these values.
                                </p>
                            )}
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
