import { lazyRouteComponent } from "@tanstack/react-router";

/**
 * The form loads apart, since most visits never need it, and ahead of the prompt (`warmFramePages` in `router.tsx`):
 * a tab left open past a release could no longer load it once the session ends.
 */
export const SignInForm = lazyRouteComponent(() => import("@/web/pages/auth/login-form"));
