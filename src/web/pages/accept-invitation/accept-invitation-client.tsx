import { startTransition, useActionState } from "react";
import { Button } from "@/web/components/ui/button";
import { Loader } from "@/web/components/ui/loader";
import { authClient } from "@/web/lib/auth-client";

const FAILED = "Couldn't accept the invitation. Try again.";
const DECLINE_FAILED = "Couldn't decline the invitation. Try again.";

type Outcome = { error?: string; left?: boolean };

/** Accepts the invitation and opens its Organization, or declines it and leaves for the dashboard. */
export default function AcceptInvitationClient({ invitationId }: { invitationId: string }) {
    const [state, accept, accepting] = useActionState(async (): Promise<Outcome> => {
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
        return { left: true };
    }, {});
    const [declined, decline, declining] = useActionState(async (): Promise<Outcome> => {
        try {
            const { error } = await authClient.organization.rejectInvitation({ invitationId });
            if (error) return { error: error.message ?? DECLINE_FAILED };
        } catch {
            return { error: DECLINE_FAILED };
        }
        window.location.assign("/");
        return { left: true };
    }, {});
    // After either, both buttons stay disabled while the browser leaves the page.
    const busy = accepting || declining || state.left || declined.left;
    const error = state.error ?? declined.error;
    return (
        <div className="pb-stack">
            {error && (
                <p className="pb-error" role="alert">
                    {error}
                </p>
            )}
            <div className="pb-two-btn">
                <Button variant="outline" disabled={busy} onClick={() => startTransition(decline)}>
                    {(declining || declined.left) && <Loader />}
                    Decline
                </Button>
                <Button disabled={busy} onClick={() => startTransition(accept)}>
                    {(accepting || state.left) && <Loader tone="ink" />}
                    {accepting || state.left ? "Joining…" : "Accept invitation"}
                </Button>
            </div>
        </div>
    );
}
