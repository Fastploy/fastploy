import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { appContracts } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import {
    PublicBrand,
    PublicCard,
    PublicFooter,
    PublicIntro,
    PublicPage,
    PublicTitle,
} from "@/web/components/custom/public-page";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import UserLoginForm from "./login-form";
import NoOrganization from "./no-organization";
import UserRegistrationForm from "./register-form";
import { useAuthCallback } from "./use-auth-callback";

/**
 * Sign-in and sign-up. Someone signed in goes on to where they were going; someone signed in without an
 * Organization is told where to go. `/me` answers 401 to everyone else, who gets the forms. `?tab=signup` opens
 * Create account, as an invitation's link does.
 */
export default function AuthPage() {
    const callbackUrl = useAuthCallback();
    const signUp = useSearchParams().get("tab") === "signup";
    const me = useApiQuery(appContracts.getMe, {}, { retry: false });
    const navigate = useNavigate();
    const leaveFor = me.data?.organization ? callbackUrl : undefined;
    useEffect(() => {
        if (leaveFor) CatchUtils.detach(navigate({ href: leaveFor, replace: true }), "continue after sign-in");
    }, [leaveFor, navigate]);
    // Until `/me` answers, and while someone signed in moves on, the page shows its ground alone.
    if (me.isPending || leaveFor) return <PublicPage width="narrow" footer={<PublicFooter />} />;
    if (me.data) return <NoOrganization email={me.data.user.email} />;
    return (
        <PublicPage title={signUp ? "Create account" : "Sign in"} width="narrow" footer={<PublicFooter />}>
            <PublicCard>
                <PublicIntro>
                    <PublicBrand />
                    <PublicTitle title="Deploy Apps on your own Servers." />
                    <VerificationOutcome />
                </PublicIntro>
                <Tabs defaultValue={signUp ? "signup" : "signin"} className="contents">
                    <TabsList className="pb-tabs">
                        <TabsTrigger value="signin">Sign in</TabsTrigger>
                        <TabsTrigger value="signup">Create account</TabsTrigger>
                    </TabsList>
                    <TabsContent value="signin" className="mt-0">
                        <UserLoginForm callbackUrl={callbackUrl} standalone />
                    </TabsContent>
                    <TabsContent value="signup" className="mt-0">
                        <UserRegistrationForm
                            callbackUrl={callbackUrl}
                            invited={callbackUrl.startsWith("/accept-invitation?")}
                        />
                    </TabsContent>
                </Tabs>
            </PublicCard>
        </PublicPage>
    );
}

/**
 * Where an emailed verification link lands (`verifiedSignInPath`), after sign-up or an email change: Better Auth adds
 * `error` when the link expired or is not valid. Sign-in sends a new link to an address that is still unverified, and
 * an email change sends one when it is asked for again.
 */
function VerificationOutcome() {
    const search = new URLSearchParams(useLocation({ select: (location) => location.searchStr }));
    if (search.get("verified") !== "1") return null;
    if (search.get("error"))
        return (
            <Alert variant="destructive">
                <AlertDescription>
                    This verification link expired or is not valid. Sign in, or change your email again, to get a new
                    one.
                </AlertDescription>
            </Alert>
        );
    return (
        <Alert role="status">
            <AlertDescription>Email verified. Sign in to continue.</AlertDescription>
        </Alert>
    );
}
