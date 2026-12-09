import { useLocation } from "@tanstack/react-router";
import { safeAuthCallback } from "@/shared/utils/auth-redirect.utils";

/** Where sign-in continues to: the `callbackURL` search parameter, kept only when it is a path on this origin. */
export function useAuthCallback(): string {
    return useLocation({
        select: (location) => safeAuthCallback(new URLSearchParams(location.searchStr).get("callbackURL")),
    });
}
