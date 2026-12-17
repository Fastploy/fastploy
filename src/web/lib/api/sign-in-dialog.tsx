import { useLocation } from "@tanstack/react-router";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import UserLoginForm from "@/web/pages/auth/login-form";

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
                    <UserLoginForm callbackUrl={pathname} onSignedIn={onSignedIn} />
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}
