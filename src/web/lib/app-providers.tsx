import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { createApiClient } from "@/shared/api/client";
import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { LiveAnnouncer } from "@/web/lib/accessibility/live-announcer";
import { RouteFocus } from "@/web/lib/accessibility/use-route-focus";
import { ApiProvider } from "@/web/lib/api/api-provider";
import { createQueryClient } from "@/web/lib/api/query-client";
import { SignInDialog } from "@/web/lib/api/sign-in-dialog";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useLiveChanges } from "@/web/lib/api/use-live-changes";

// TanStack Query's devtools, only while developing; production never loads them.
const QueryDevtools = import.meta.env.DEV
    ? lazy(() => import("@tanstack/react-query-devtools").then((module) => ({ default: module.ReactQueryDevtools })))
    : () => null;

/** What a failed query or change does beyond its own presentation: sign in again on a 401, `/me` again on a 403. */
function problemHandler(queryClient: QueryClient, signedIn: boolean, askToSignIn: () => void) {
    return (error: unknown) => {
        if (!(error instanceof ApiProblem)) return;
        if (error.status === 401 && signedIn) askToSignIn();
        // The person lost access to something: what they may do is read again, so its controls go away.
        if (error.status === 403)
            CatchUtils.detach(
                queryClient.invalidateQueries({ queryKey: keys.prefix(appContracts.getMe) }),
                "Reading /me again",
            );
    };
}

/**
 * Whether someone is signed in: `/me` answers 401 to a visitor. `undefined` until it first answered, so a page shows
 * a skeleton rather than the wrong frame. A later read of `/me` that has no answer yet keeps the last one: a visitor's
 * failed read is read again whenever a page asks for `/me`, and the frame must not swap the page out meanwhile.
 */
export function useSignedIn(): boolean | undefined {
    const { data, error } = useApiQuery(appContracts.getMe, {}, { retry: false });
    const answer = data ? true : error ? false : undefined;
    const [known, setKnown] = useState(answer);
    if (answer !== undefined && answer !== known) setKnown(answer);
    return answer ?? known;
}

/** Keeps the mounted queries live for someone signed in (`useLiveChanges`), and asks to sign in again on a 401. */
function SessionEffects({
    queryClient,
    onProblem,
    askToSignIn,
}: {
    queryClient: QueryClient;
    onProblem: { current: (error: unknown) => void };
    askToSignIn: () => void;
}) {
    const signedIn = useSignedIn() === true;
    useEffect(() => {
        onProblem.current = problemHandler(queryClient, signedIn, askToSignIn);
    }, [queryClient, signedIn, onProblem, askToSignIn]);
    useLiveChanges(signedIn);
    return null;
}

/**
 * Every provider the dashboard's client side needs, mounted once by the root route: TanStack Query, the typed API
 * client, live changes, the live announcer and route focus, and the sign-in prompt.
 */
export function AppProviders({ children }: { children: ReactNode }) {
    const [signInOpen, setSignInOpen] = useState(false);
    const onProblem = useRef<(error: unknown) => void>(() => undefined);
    const [queryClient] = useState(() => createQueryClient({ onProblem: (error) => onProblem.current(error) }));
    const [client] = useState(() => createApiClient({ origin: "" }));
    const [askToSignIn] = useState(() => () => setSignInOpen(true));
    const signedInAgain = () => {
        setSignInOpen(false);
        // Everything is read again as whoever signed in; the page and what was typed on it stay.
        CatchUtils.detach(queryClient.invalidateQueries(), "Reading everything again");
    };
    return (
        <QueryClientProvider client={queryClient}>
            <ApiProvider client={client}>
                <LiveAnnouncer>
                    <RouteFocus />
                    <SessionEffects queryClient={queryClient} onProblem={onProblem} askToSignIn={askToSignIn} />
                    {children}
                    <SignInDialog open={signInOpen} onOpenChange={setSignInOpen} onSignedIn={signedInAgain} />
                    <Suspense>
                        <QueryDevtools />
                    </Suspense>
                </LiveAnnouncer>
            </ApiProvider>
        </QueryClientProvider>
    );
}
