import { useLayoutEffect, useRef, useTransition } from "react";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { focusPageTitle } from "@/web/lib/accessibility/use-route-focus";
import type { ProblemPresentation, ProblemTechnical } from "@/web/lib/api/problem-ui";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { TechnicalDetails } from "./technical-details";

/** "Status 503 · compute_offline · Request ID 5f0c…": what someone reports when they ask for help. */
function technicalLine({ status, code, requestId }: ProblemTechnical) {
    return [`Status ${status}`, code, requestId && `Request ID ${requestId}`].filter(Boolean).join(" · ");
}

/**
 * A problem the API answered, in place of what failed to load or save: what failed, the fix when Fastploy knows it,
 * and the status, code and request ID under Technical details. An offline Compute shows in amber. `onRetry` reads
 * again what failed to load; a refusal, a missing object and an ended session offer no retry, which would answer the
 * same.
 */
export function ErrorBlock({
    presentation,
    onRetry,
    className,
}: {
    presentation: ProblemPresentation;
    onRetry?: () => Promise<unknown>;
    className?: string;
}) {
    const fix = presentation.kind === "inline" ? presentation.fix : undefined;
    return (
        <Alert variant={presentation.tone === "warning" ? "warning" : "destructive"} className={className}>
            <AlertDescription className="space-y-2">
                <p className="text-foreground">{presentation.summary}</p>
                {fix && <p>{fix}</p>}
                {presentation.kind === "signIn" && <SignInAgain />}
                {presentation.technical && <TechnicalDetails>{technicalLine(presentation.technical)}</TechnicalDetails>}
                {onRetry && presentation.kind === "inline" && <RetryButton onRetry={onRetry} />}
            </AlertDescription>
        </Alert>
    );
}

function SignInAgain() {
    const pathname = usePageLocation((location) => location.pathname);
    return (
        <Link href={`/auth?callbackURL=${encodeURIComponent(pathname)}`} className="text-foreground underline">
            Sign in again
        </Link>
    );
}

/**
 * Keeps the focus while it reads again, and hands it to the page's title when what loaded takes the button's place. A
 * dialog keeps the focus inside itself.
 */
function RetryButton({ onRetry }: { onRetry: () => Promise<unknown> }) {
    const button = useRef<HTMLButtonElement>(null);
    const [retrying, startRetry] = useTransition();
    useLayoutEffect(() => {
        const held = button.current;
        return () => {
            if (held && document.activeElement === held && !held.closest("[role=dialog], [role=alertdialog]"))
                queueMicrotask(focusPageTitle);
        };
    }, []);
    const retry = () =>
        startRetry(async () => {
            await onRetry();
        });
    return (
        <Button
            type="button"
            variant="outline"
            size="sm"
            ref={button}
            aria-disabled={retrying}
            onClick={retrying ? undefined : retry}
        >
            {retrying ? "Trying again…" : "Try again"}
        </Button>
    );
}
