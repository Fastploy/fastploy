import { verifiedSignInPath } from "@/shared/utils/auth-redirect.utils";

/**
 * Better Auth's verification link goes to the `callbackURL` its caller gave, which is `/` when someone signs in before
 * verifying. Every link lands on sign-in instead, so the person reads that the email is verified, or why the link
 * failed, whichever way they got it.
 */
export function landOnSignIn(url: string): string {
    const link = new URL(url);
    link.searchParams.set("callbackURL", verifiedSignInPath(link.searchParams.get("callbackURL")));
    return link.toString();
}
