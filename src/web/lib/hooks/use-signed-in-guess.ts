import { useEffect } from "react";
import { documentCookies, rememberPref } from "@/web/lib/utils/browser-prefs.utils";

/** Whether this browser was signed in when `/me` last answered; a guess only, for the first paint of a public page. */
const SIGNED_IN_COOKIE = "fp-signed-in";

function readSignedInHint(): boolean | undefined {
    const value = documentCookies().get(SIGNED_IN_COOKIE)?.value;
    return value === "1" ? true : value === "0" ? false : undefined;
}

/**
 * `/me`'s answer, or, until it comes, whether this browser was signed in last time. The docs, open to everyone, paint
 * in the frame they will end in, the product's or a visitor's, instead of a skeleton that the right one replaces.
 */
export function useSignedInGuess(signedIn: boolean | undefined) {
    useEffect(() => {
        if (signedIn !== undefined) rememberPref(SIGNED_IN_COOKIE, signedIn ? "1" : "0");
    }, [signedIn]);
    return signedIn ?? readSignedInHint();
}
