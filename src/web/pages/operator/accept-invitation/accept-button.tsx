import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { SwitchAccountButton } from "@/web/components/custom/switch-account-button";
import { Button } from "@/web/components/ui/button";
import { useFragmentToken } from "@/web/lib/hooks/use-fragment-token";
import { Actions } from "@/web/lib/utils/actions.utils";
import { useOperatorChange } from "../use-operator-change";

export default function AcceptButton() {
    const navigate = useNavigate();
    const send = useOperatorChange(appContracts.acceptPlatformInvitation);
    const [pending, setPending] = useState(false);
    const token = useFragmentToken();

    if (token === undefined)
        return (
            <Button disabled className="w-full">
                Loading invitation…
            </Button>
        );
    if (!token)
        return (
            <p className="danger-text text-copy-13" role="alert">
                This invitation link is incomplete. Ask for a new one.
            </p>
        );

    return (
        <div className="op-auth-stack">
            <Button
                className="w-full"
                disabled={pending}
                onClick={Actions.handler(async () => {
                    setPending(true);
                    try {
                        const accepted = await send(
                            { body: { token } },
                            "Platform invitation accepted.",
                            "Accepting invitation…",
                        );
                        // This session stays signed in with the new role; the account's other sessions end.
                        if (accepted) await navigate({ href: "/operator" });
                    } finally {
                        setPending(false);
                    }
                })}
            >
                {pending ? "Accepting…" : "Accept invitation"}
            </Button>
            <SwitchAccountButton
                returnTo="/operator/accept-invitation"
                fragment={`token=${encodeURIComponent(token)}`}
            />
        </div>
    );
}
