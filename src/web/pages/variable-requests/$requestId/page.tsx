import { IconKeyFilled, IconTerminal2Filled } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { VariableRequestStatusModel } from "@/shared/model/variable-request.model";
import {
    PublicBrand,
    PublicCard,
    PublicIntro,
    PublicMark,
    PublicPage,
    PublicTitle,
} from "@/web/components/custom/public-page";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { useApiQuery } from "@/web/lib/api/use-api";
import { VariableRequestForm } from "./variable-request-form";

/** Where a person enters variable values someone, usually an agent, asked for. */
export default function VariableRequestPage({ requestId }: { requestId: string }) {
    const { data: request, isPending } = useApiQuery(appContracts.getVariableRequest, { params: { requestId } });
    const { data: me } = useApiQuery(appContracts.getMe, {}, { retry: false });
    const footer = (
        <>
            {me && <span>Signed in as {me.user.email}</span>}
            <a href="/">Dashboard</a>
            <a href="/docs">Docs</a>
        </>
    );
    return (
        <PublicPage title={isPending ? undefined : "Set variables"} width="wide" footer={footer}>
            {!isPending && (
                <PublicCard>
                    {!request ? (
                        <Refused title="Request not found" text="This link names no request you can see." />
                    ) : !request.canWrite ? (
                        <Refused
                            title="You don't have access to this"
                            text={`Ask someone who may change the variables of ${request.projectName} to enter these values.`}
                        />
                    ) : (
                        <>
                            <PublicIntro>
                                <PublicBrand />
                                <PublicTitle
                                    title="Set variables"
                                    lede={
                                        <>
                                            Saved directly to <strong>{request.destination}</strong>. Encrypted at rest
                                            and never shown back to the requester.
                                        </>
                                    }
                                />
                                <RequestedBy by={request.requestedBy} status={request.status} />
                                {request.note && <p className="pb-req-note">{request.note}</p>}
                            </PublicIntro>
                            <VariableRequestForm
                                requestId={requestId}
                                status={request.status}
                                destination={request.destination}
                            />
                        </>
                    )}
                </PublicCard>
            )}
        </PublicPage>
    );
}

/** A request this person can't fill in. */
function Refused({ title, text }: { title: string; text: string }) {
    return (
        <>
            <PublicBrand />
            <PublicMark icon={IconKeyFilled} tone="warn" />
            <PublicTitle title={title} lede={text} />
        </>
    );
}

/** Who asked, and until when the link takes values. */
function RequestedBy({ by, status }: { by: string | null; status: VariableRequestStatusModel }) {
    const open = !status.completedAt && !status.expired;
    if (!by && !open) return null;
    return (
        <p className="pb-req-meta">
            <IconTerminal2Filled aria-hidden="true" />
            <span>
                {by ? (
                    <>
                        <strong>{by}</strong> asks for these values.
                    </>
                ) : (
                    "Someone asks for these values."
                )}
            </span>
            {open && (
                <span className="pb-exp">
                    Expires <RelativeTime at={status.expiresAt} />
                </span>
            )}
        </p>
    );
}
