import { IconLockFilled } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { ApiProblem } from "@/shared/api/problem";
import { domainContracts } from "@/shared/contracts/app/domains";
import { PublicBrand, PublicCard, PublicMark, PublicPage, PublicTitle } from "@/web/components/custom/public-page";
import { SwitchAccountButton } from "@/web/components/custom/switch-account-button";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";

/** The address the visitor was on its way to, when the link names one. */
function hostOf(returnTo: string) {
    try {
        return new URL(returnTo).host || undefined;
    } catch {
        return undefined;
    }
}

/** Team login: a team-protected App sends people here, and they go back signed in when they may see it. */
export default function RouteAuthPage() {
    const query = useSearchParams();
    const [app, returnTo] = [query.get("app") ?? "", query.get("return") ?? ""];
    const [problem, setProblem] = useState<string>();
    const signIn = useApiMutation(domainContracts.signInToRoute, {
        problems: "caller",
        onSuccess: ({ redirect }) => window.location.assign(redirect),
    });
    const { mutate } = signIn;
    const here = `/route-auth?${new URLSearchParams({ app, return: returnTo })}`;
    // The hand-off is minted by a POST, once, as the page opens.
    useEffect(() => {
        mutate(
            { body: { appId: app, return: returnTo } },
            {
                onError: (error) => {
                    if (error instanceof ApiProblem && error.status === 401) {
                        window.location.assign(`/auth?callbackURL=${encodeURIComponent(here)}`);
                        return;
                    }
                    setProblem(presentFailure(error).summary);
                },
            },
        );
    }, [mutate, app, returnTo, here]);
    const host = hostOf(returnTo);
    const footer = (
        <>
            <span>Protected by Fastploy Team login</span>
            <a href="/docs/domains#team-login">How Protection works</a>
        </>
    );
    return (
        <PublicPage title={problem ? "No access to this App" : "Signing you in"} footer={footer}>
            <PublicCard>
                <PublicBrand />
                {problem ? (
                    <>
                        <PublicMark icon={IconLockFilled} tone="danger" />
                        <PublicTitle title="No access to this App" lede={problem} />
                        <div className="pb-stack">
                            <Button size="lg" asChild>
                                <Link href="/">Back to Overview</Link>
                            </Button>
                            <SwitchAccountButton returnTo={here} variant="ghost" size="lg" />
                        </div>
                    </>
                ) : (
                    <div className="pb-handoff">
                        <Loader size="lg" />
                        <PublicTitle title="Signing you in" lede="One moment, checking that you may open this App." />
                        {host && <span className="pb-host">{host}</span>}
                    </div>
                )}
            </PublicCard>
        </PublicPage>
    );
}
