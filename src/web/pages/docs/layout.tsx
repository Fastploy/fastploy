import { Outlet } from "@tanstack/react-router";
import { appContracts } from "@/shared/contracts/app";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { DocsNav } from "./docs-nav";

/** The docs are public. Signed-in people read them inside the product; everyone else gets a slim header. */
export default function DocsLayout() {
    // `/me` answers 401 to a visitor; anyone signed in reads the docs inside the product's frame.
    const { data: me } = useApiQuery(appContracts.getMe, {}, { retry: false });
    return (
        <div className="pb-16">
            {!me && (
                <header className="mb-8 flex items-center justify-between gap-4 border-b pb-4">
                    <Link href="/docs" className="flex items-center gap-2 text-heading-16">
                        <FastployLogo className="size-6" />
                        Fastploy docs
                    </Link>
                    <Button asChild variant="outline" size="sm">
                        <Link href="/auth">Sign in</Link>
                    </Button>
                </header>
            )}
            <div className="lg:grid lg:grid-cols-[12rem_minmax(0,1fr)] lg:gap-12">
                <DocsNav />
                <div className="min-w-0">
                    <Outlet />
                </div>
            </div>
        </div>
    );
}
