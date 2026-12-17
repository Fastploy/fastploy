import { Button } from "@/web/components/ui/button";
import { Loader } from "@/web/components/ui/loader";

/** A sign-in form's last row: why it refused, and its one button, the form's width. */
export function SignInFooter({
    loading,
    errorMessages,
    label = "Sign in",
}: {
    loading: boolean;
    errorMessages: string | undefined;
    label?: string;
}) {
    return (
        <div className="pb-submit">
            {errorMessages && (
                <p className="pb-error" role="alert">
                    {errorMessages}
                </p>
            )}
            <Button type="submit" size="lg" disabled={loading}>
                {loading && <Loader tone="ink" />}
                {label}
            </Button>
        </div>
    );
}
