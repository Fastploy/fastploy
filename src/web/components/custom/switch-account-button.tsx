import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/web/components/ui/button";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";

/**
 * Signs out and opens sign-in, which then leads back to `returnTo`. A `fragment`, such as an invitation's token,
 * rides along in the address bar and never reaches the server.
 */
export function SwitchAccountButton({
    returnTo,
    fragment,
    label = "Switch account",
    variant = "outline",
    size = "default",
}: {
    returnTo: string;
    fragment?: string;
    label?: string;
    variant?: "default" | "outline" | "ghost";
    size?: "default" | "lg";
}) {
    const [pending, setPending] = useState(false);
    const switchAccount = async () => {
        setPending(true);
        try {
            const { error } = await authClient.signOut();
            if (error) throw new Error(error.message);
            // The button stays busy while the browser leaves the page.
            window.location.assign(
                `/auth?callbackURL=${encodeURIComponent(returnTo)}${fragment ? `#${fragment}` : ""}`,
            );
        } catch {
            setPending(false);
            toast.error("Couldn't sign out. Try again.");
        }
    };
    return (
        <Button
            variant={variant}
            size={size}
            className="w-full"
            disabled={pending}
            onClick={Actions.handler(switchAccount)}
        >
            {pending ? "Signing out…" : label}
        </Button>
    );
}
