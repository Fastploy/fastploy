import { useEffect } from "react";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { useApiQuery } from "@/web/lib/api/use-api";
import { documentCookies, rememberPref } from "@/web/lib/utils/browser-prefs.utils";

/** Whether this browser was signed in when `/me` last answered; a guess only, for the first paint of a public page. */
const SIGNED_IN_COOKIE = "fp-signed-in";

/** Thirty days: a session outlives it rarely, so an old guess rarely paints the wrong frame. */
const HINT_MAX_AGE = 30 * 24 * 60 * 60;

function readSignedInHint(): boolean | undefined {
    const value = documentCookies().get(SIGNED_IN_COOKIE)?.value;
    return value === "1" ? true : value === "0" ? false : undefined;
}

/**
 * `/me`'s answer, or, until it comes, whether this browser was signed in last time. The docs, open to everyone, paint
 * in the frame they will end in, the product's or a visitor's, instead of a skeleton that the right one replaces. Only
 * a 401 says this browser is a visitor's: a server error or a dropped connection leaves the last guess as it was.
 */
export function useSignedInGuess(signedIn: boolean | undefined) {
    const { error } = useApiQuery(appContracts.getMe, {}, { retry: false });
    const visitor = error instanceof ApiProblem && error.status === 401;
    useEffect(() => {
        if (signedIn) rememberPref(SIGNED_IN_COOKIE, "1", HINT_MAX_AGE);
        else if (visitor) rememberPref(SIGNED_IN_COOKIE, "0", HINT_MAX_AGE);
    }, [signedIn, visitor]);
    return signedIn ?? readSignedInHint();
}
