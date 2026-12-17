import { Outlet } from "@tanstack/react-router";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { useSignedIn } from "@/web/lib/app-providers";
import { useSignedInGuess } from "@/web/lib/hooks/use-signed-in-guess";

/** The docs are public. Signed-in people read them inside the product; everyone else gets a slim header. */
export default function DocsLayout() {
    // Until `/me` answers, the header follows the frame the root painted, so neither moves when it does.
    const signedIn = useSignedInGuess(useSignedIn());
    return (
        <>
            {signedIn !== true && (
                <header className="docs dc-visitor">
                    <Link href="/docs" className="dc-visitor-brand">
                        <FastployLogo className="size-6" />
                        Fastploy docs
                    </Link>
                    <Button asChild variant="outline" size="sm">
                        <Link href="/auth">Sign in</Link>
                    </Button>
                </header>
            )}
            <Outlet />
        </>
    );
}
