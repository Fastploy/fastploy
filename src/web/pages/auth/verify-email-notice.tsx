import { useState } from "react";
import { Button } from "@/web/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/web/components/ui/card";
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
        <Card className="w-full">
            <CardHeader>
                <CardTitle>Check your email</CardTitle>
                <CardDescription role="status">
                    Open the link we sent to <span className="text-foreground">{email}</span> within an hour, then sign
                    in.
                </CardDescription>
            </CardHeader>
            <CardFooter className="flex-col items-stretch gap-3">
                {outcome && (
                    <p
                        {...(outcome.ok ? { "aria-live": "polite" } : { role: "alert" })}
                        className={outcome.ok ? "text-sm" : "text-sm text-danger"}
                    >
                        {outcome.message}
                    </p>
                )}
                <Button variant="outline" disabled={sending} onClick={Actions.handler(sendAgain)}>
                    Send another link
                </Button>
                <a href={signInHref(callbackUrl)} className="text-center text-sm underline">
                    Return to sign in
                </a>
            </CardFooter>
        </Card>
    );
}
