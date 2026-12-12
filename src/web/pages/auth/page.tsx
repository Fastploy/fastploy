import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { appContracts } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import CenteredPage from "@/web/components/custom/centered-page";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useApiQuery } from "@/web/lib/api/use-api";
import UserLoginForm from "./login-form";
import NoOrganization from "./no-organization";
import UserRegistrationForm from "./register-form";
import { useAuthCallback } from "./use-auth-callback";

/**
 * Sign-in and sign-up. Someone signed in goes on to where they were going; someone signed in without an
 * Organization is told where to go. `/me` answers 401 to everyone else, who gets the forms.
 */
export default function AuthPage() {
    const callbackUrl = useAuthCallback();
    const { data: me } = useApiQuery(appContracts.getMe, {}, { retry: false });
    const navigate = useNavigate();
    const leaveFor = me?.organization ? callbackUrl : undefined;
    useEffect(() => {
        if (leaveFor) CatchUtils.detach(navigate({ href: leaveFor, replace: true }), "continue after sign-in");
    }, [leaveFor, navigate]);
    if (leaveFor) return null;
    if (me) return <NoOrganization email={me.user.email} />;
    return (
        <CenteredPage
            mark={<FastployLogo className="size-6" />}
            title="Fastploy"
            description="Deploy Apps on your own Servers."
        >
            <VerificationOutcome />
            <Tabs defaultValue="signin" className="flex w-full flex-col gap-4">
                <TabsList variant="segmented" className="mx-auto">
                    <TabsTrigger value="signin">Sign in</TabsTrigger>
                    <TabsTrigger value="signup">Create account</TabsTrigger>
                </TabsList>
                <TabsContent value="signin">
                    <UserLoginForm callbackUrl={callbackUrl} />
                </TabsContent>
                <TabsContent value="signup">
                    <UserRegistrationForm
                        callbackUrl={callbackUrl}
                        invited={callbackUrl.startsWith("/accept-invitation?")}
                    />
                </TabsContent>
            </Tabs>
        </CenteredPage>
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
