import { IconMailFilled } from "@tabler/icons-react";
import { useState } from "react";
import { PublicMark, PublicTakeover, PublicTitle } from "@/web/components/custom/public-page";
import { Button } from "@/web/components/ui/button";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";

/** Sign-in for the account, keeping where it goes next, such as an invitation. */
function signInHref(callbackUrl: string) {
    return callbackUrl === "/" ? "/auth" : `/auth?callbackURL=${encodeURIComponent(callbackUrl)}`;
}

/**
 * What a new account does next: open the emailed link, or ask for another one. Better Auth answers an address that has
 * no unverified account the same way, so sending again reveals nothing either.
 */
export function VerifyEmailNotice({ email, callbackUrl }: { email: string; callbackUrl: string }) {
    const [sending, setSending] = useState(false);
    const [outcome, setOutcome] = useState<{ ok: boolean; message: string }>();

    const sendAgain = async () => {
        setSending(true);
        setOutcome(undefined);
        try {
            const { error } = await authClient.sendVerificationEmail({ email, callbackURL: callbackUrl });
            if (!error) return setOutcome({ ok: true, message: "Sent another link" });
            setOutcome({
                ok: false,
                message:
                    error.status === 429
                        ? "Too many attempts. Try again in a minute."
                        : "Couldn't send another link. Try again.",
            });
        } catch {
            setOutcome({ ok: false, message: "Couldn't send another link. Try again." });
        } finally {
            setSending(false);
        }
    };

    return (
        <PublicTakeover>
            <PublicMark icon={IconMailFilled} />
            <PublicTitle
                title="Check your email"
                lede={
                    <span role="status">
                        Open the link we sent to <strong>{email}</strong> within an hour, then sign in.
                    </span>
                }
            />
            <div className="pb-stack">
                {outcome && (
                    <p
                        {...(outcome.ok ? { "aria-live": "polite" } : { role: "alert" })}
                        className={outcome.ok ? "pb-notice" : "pb-error"}
                    >
                        {outcome.message}
                    </p>
                )}
                <Button size="lg" variant="outline" disabled={sending} onClick={Actions.handler(sendAgain)}>
                    Send another link
                </Button>
                <a href={signInHref(callbackUrl)} className="pb-text-link">
                    Return to sign in
                </a>
            </div>
        </PublicTakeover>
    );
}
