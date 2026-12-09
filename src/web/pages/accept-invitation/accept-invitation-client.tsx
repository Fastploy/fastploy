import { startTransition, useActionState } from "react";
import { Button } from "@/web/components/ui/button";
import { authClient } from "@/web/lib/auth-client";

const FAILED = "Couldn't accept the invitation. Try again.";

export default function AcceptInvitationClient({ invitationId }: { invitationId: string }) {
    const [state, accept, pending] = useActionState(async (): Promise<{ error?: string; joined?: boolean }> => {
        try {
            const { error } = await authClient.organization.acceptInvitation({ invitationId });
            if (error) return { error: error.message ?? FAILED };
        } catch {
            return { error: FAILED };
        }
        window.location.assign("/");
        return { joined: true };
    }, {});
    // After joining, the button stays disabled while the browser leaves the page.
    const busy = pending || state.joined;
    return (
        <div className="space-y-3">
            <Button className="w-full" disabled={busy} onClick={() => startTransition(accept)}>
                {busy ? "Joining…" : "Accept invitation"}
            </Button>
            {state.error && <p className="text-sm text-destructive">{state.error}</p>}
        </div>
    );
}
