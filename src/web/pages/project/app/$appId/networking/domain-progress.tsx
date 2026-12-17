import { IconCheck, IconClockHour4Filled } from "@tabler/icons-react";
import type { AppDomainStatus } from "@/shared/model/app-domain.model";
import { Loader } from "@/web/components/ui/loader";
import { cn } from "@/web/lib/utils/utils";

type Step = { status: AppDomainStatus; label: string };
type StepState = "done" | "working" | "waiting" | "next";

/** The steps in the order Fastploy checks them; a generated domain has no domain to verify. */
function stepsFor(customDomain: boolean): Step[] {
    return [
        ...(customDomain ? [{ status: "PENDING_VERIFICATION" as const, label: "Verify domain" }] : []),
        { status: "ISSUING_CERTIFICATE", label: "HTTPS certificate" },
        { status: "PENDING_DNS", label: "DNS" },
        { status: "WAITING_FOR_DEPLOYMENT", label: "Deploy" },
    ];
}

/**
 * Who the current step waits on: Fastploy issues certificates, publishes its generated domains' DNS and writes
 * the records of domains it manages in Cloudflare; people verify their other domains, add their DNS records
 * and deploy.
 */
function currentState(status: AppDomainStatus, customDomain: boolean, managed: boolean): StepState {
    if (status === "ISSUING_CERTIFICATE") return "working";
    if (status === "PENDING_DNS" && (!customDomain || managed)) return "working";
    if (status === "PENDING_VERIFICATION" && managed) return "working";
    return "waiting";
}

const stateText: Record<StepState, string> = {
    done: "done",
    working: "in progress",
    waiting: "waiting for you",
    next: "not started",
};

/** Where a domain is on its way to live, one step at a time. `managed`: Fastploy writes its records in Cloudflare. */
export function DomainProgress({
    status,
    customDomain,
    managed = false,
}: {
    status: AppDomainStatus;
    customDomain: boolean;
    managed?: boolean;
}) {
    const steps = stepsFor(customDomain);
    const current = steps.findIndex((step) => step.status === status);
    if (current < 0) return null;
    return (
        <ol aria-label="Progress" className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {steps.map((step, index) => {
                const state: StepState =
                    index < current ? "done" : index === current ? currentState(status, customDomain, managed) : "next";
                return (
                    <li key={step.status} className="flex items-center gap-2">
                        {index > 0 && <span aria-hidden="true" className="h-px w-3 bg-border" />}
                        <span
                            className={cn(
                                "inline-flex items-center gap-1 text-label-12",
                                state === "done" && "text-muted-foreground",
                                state === "working" && "text-foreground",
                                state === "waiting" && "text-warning",
                                state === "next" && "text-muted-foreground/70",
                            )}
                        >
                            <StepIcon state={state} />
                            {step.label}
                            <span className="sr-only">, {stateText[state]}</span>
                        </span>
                    </li>
                );
            })}
        </ol>
    );
}

function StepIcon({ state }: { state: StepState }) {
    if (state === "done") return <IconCheck aria-hidden="true" className="size-3.5 text-success" />;
    if (state === "working") return <Loader className="size-3.5 text-info" />;
    if (state === "waiting") return <IconClockHour4Filled aria-hidden="true" className="size-3.5" />;
    return <span aria-hidden="true" className="size-2.5 rounded-full border border-current" />;
}
