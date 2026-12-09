import { IconLock } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { ApiProblem } from "@/shared/api/problem";
import { domainContracts } from "@/shared/contracts/app/domains";
import CenteredPage from "@/web/components/custom/centered-page";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";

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
    // The hand-off is minted by a POST, once, as the page opens.
    useEffect(() => {
        mutate(
            { body: { appId: app, return: returnTo } },
            {
                onError: (error) => {
                    if (error instanceof ApiProblem && error.status === 401) {
                        const back = `/route-auth?${new URLSearchParams({ app, return: returnTo })}`;
                        window.location.assign(`/auth?callbackURL=${encodeURIComponent(back)}`);
                        return;
                    }
                    setProblem(presentFailure(error).summary);
                },
            },
        );
    }, [mutate, app, returnTo]);
    if (!problem) return <CenteredPage icon={IconLock} title="Signing you in" description="One moment." />;
    return <CenteredPage icon={IconLock} title="No access to this App" description={problem} />;
}
