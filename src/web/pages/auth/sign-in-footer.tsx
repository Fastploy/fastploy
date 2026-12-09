import { Button } from "@/web/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader } from "@/web/components/ui/card";
import { Spinner } from "@/web/components/ui/spinner";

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
        <CardFooter className="flex-col items-stretch gap-3">
            {errorMessages && <p className="text-sm text-danger">{errorMessages}</p>}
            <Button type="submit" className="w-full" disabled={loading}>
                {loading ? <Spinner className="size-6" /> : label}
            </Button>
        </CardFooter>
    );
}

/** A message in place of a finished or unusable form, with the one link that moves on from it. */
export function AuthNotice({
    message,
    href = "/auth",
    link = "Return to sign in",
}: {
    message: string | undefined;
    href?: string;
    link?: string;
}) {
    return (
        <Card className="w-full">
            <CardHeader>
                <CardDescription role="status">{message}</CardDescription>
            </CardHeader>
            <CardFooter>
                <a href={href} className="text-sm underline">
                    {link}
                </a>
            </CardFooter>
        </Card>
    );
}
