import { lazyRouteComponent, useLocation } from "@tanstack/react-router";
import { Suspense } from "react";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Skeleton } from "@/web/components/ui/skeleton";

/**
 * The form loads apart, since most visits never need it, and ahead of the prompt (`warmFramePages` in `router.tsx`):
 * a tab left open past a release could no longer load it once the session ends.
 */
export const SignInForm = lazyRouteComponent(() => import("@/web/pages/auth/login-form"));

/** The form's own fields and button at their sizes, for a session that ends before the form has loaded. */
function SignInFormLoading() {
    return (
        <div className="pb-form" role="status" aria-label="Loading the sign-in form">
            {["Email", "Password"].map((label) => (
                <div key={label} className="field-item">
                    <span className="label">{label}</span>
                    <Skeleton className="input" />
                </div>
            ))}
            <div className="pb-submit">
                <Button size="lg" disabled>
                    Sign in
                </Button>
            </div>
        </div>
    );
}

/**
 * The Connection prompt for a session that ended while a page was open: signing in again here keeps the page, what was
 * typed on it and its staged changes, and then reads everything again.
 */
export function SignInDialog({
    open,
    onOpenChange,
    onSignedIn,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSignedIn: () => void;
}) {
    const pathname = useLocation({ select: (location) => location.pathname });
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>Sign in again</DialogTitle>
                    <DialogDescription>
                        Your session ended. Sign in to continue where you were; this page stays as it is.
                    </DialogDescription>
                </DialogHeader>
                <DialogBody>
                    <Suspense fallback={<SignInFormLoading />}>
                        <SignInForm callbackUrl={pathname} onSignedIn={onSignedIn} />
                    </Suspense>
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}
