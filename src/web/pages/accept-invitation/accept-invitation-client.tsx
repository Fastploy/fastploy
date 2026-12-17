import { startTransition, useActionState } from "react";
import { Button } from "@/web/components/ui/button";
import { Loader } from "@/web/components/ui/loader";
import { authClient } from "@/web/lib/auth-client";

const FAILED = "Couldn't accept the invitation. Try again.";

export default function AcceptInvitationClient({ invitationId }: { invitationId: string }) {
    const [state, accept, pending] = useActionState(async (): Promise<{ error?: string; joined?: boolean }> => {
        try {
            const { data, error } = await authClient.organization.acceptInvitation({ invitationId });
            if (error) return { error: error.message ?? FAILED };
            // Accepting makes the Organization active but leaves the session cookie naming the old one for minutes,
            // so the pages would read the old Organization while changes went to the new one. Switching rewrites it;
            // the membership already exists, so a failed switch only delays that by those minutes.
            await authClient.organization
                .setActive({ organizationId: data.member.organizationId })
                .catch(() => undefined);
        } catch {
            return { error: FAILED };
        }
        window.location.assign("/");
        return { joined: true };
    }, {});
    // After joining, the button stays disabled while the browser leaves the page.
    const busy = pending || state.joined;
    return (
        <div className="pb-stack">
            {state.error && (
                <p className="pb-error" role="alert">
                    {state.error}
                </p>
            )}
            <Button size="lg" disabled={busy} onClick={() => startTransition(accept)}>
                {busy && <Loader tone="ink" />}
                {busy ? "Joining…" : "Accept invitation"}
            </Button>
        </div>
    );
}
