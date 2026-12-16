import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Link } from "@/web/components/ui/link";
import type { ProblemPresentation, ProblemTechnical } from "@/web/lib/api/problem-ui";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { TechnicalDetails } from "./technical-details";

/** "Status 503 · compute_offline · Request ID 5f0c…": what someone reports when they ask for help. */
function technicalLine({ status, code, requestId }: ProblemTechnical) {
    return [`Status ${status}`, code, requestId && `Request ID ${requestId}`].filter(Boolean).join(" · ");
}

/**
 * A problem the API answered, in place of what failed to load or save: what failed, the fix when Fastploy knows it,
 * and the status, code and request ID under Technical details. An offline Compute shows in amber.
 */
export function ErrorBlock({ presentation, className }: { presentation: ProblemPresentation; className?: string }) {
    const pathname = usePageLocation((location) => location.pathname);
    const fix = presentation.kind === "inline" ? presentation.fix : undefined;
    return (
        <Alert variant={presentation.tone === "warning" ? "warning" : "destructive"} className={className}>
            <AlertDescription className="space-y-2">
                <p className="text-foreground">{presentation.summary}</p>
                {fix && <p>{fix}</p>}
                {presentation.kind === "signIn" && (
                    <Link
                        href={`/auth?callbackURL=${encodeURIComponent(pathname)}`}
                        className="text-foreground underline"
                    >
                        Sign in again
                    </Link>
                )}
                <TechnicalDetails>{technicalLine(presentation.technical)}</TechnicalDetails>
            </AlertDescription>
        </Alert>
    );
}
