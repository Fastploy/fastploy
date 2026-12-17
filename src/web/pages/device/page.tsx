import { IconTerminal2Filled } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { PublicCard, PublicFooter, PublicMark, PublicPage, PublicTitle } from "@/web/components/custom/public-page";
import { Button } from "@/web/components/ui/button";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { DeviceApproval, DeviceCodeForm } from "./device-approval";

/** Where a person approves a Fastploy CLI login started in a terminal (RFC 8628). */
export default function DevicePage() {
    const code = useSearchParams().get("code") ?? undefined;
    const login = useApiQuery(appContracts.getDeviceLogin, { query: code ? { code } : {} }, { retry: false });
    // Sign in first, then back to the same code.
    const signIn =
        login.error instanceof ApiProblem && login.error.status === 401
            ? `/auth?callbackURL=${encodeURIComponent(code ? `/device?code=${code}` : "/device")}`
            : undefined;
    const navigate = useNavigate();
    useEffect(() => {
        if (signIn) CatchUtils.detach(navigate({ href: signIn, replace: true }), "open sign-in");
    }, [signIn, navigate]);
    const pending = login.data?.pending;
    return (
        <PublicPage title={login.data && "Sign in to the Fastploy CLI"} width="narrow" footer={<PublicFooter />}>
            {login.data && (
                <PublicCard>
                    <PublicMark icon={IconTerminal2Filled} />
                    <PublicTitle
                        title="Sign in to the Fastploy CLI"
                        lede={
                            pending
                                ? `${pending.deviceName} wants access to your account.`
                                : "Enter the code your terminal shows."
                        }
                    />
                    {pending ? (
                        <DeviceApproval
                            userCode={pending.userCode}
                            organizationName={pending.organizationName}
                            projects={pending.projects}
                        />
                    ) : (
                        <DeviceCodeForm invalid={!!code} />
                    )}
                </PublicCard>
            )}
            {login.isError && !signIn && (
                <PublicCard>
                    <PublicMark icon={IconTerminal2Filled} tone="danger" />
                    <PublicTitle title="Couldn't open this CLI login" lede="Something failed on our side." />
                    <Button size="lg" variant="outline" onClick={() => void login.refetch()}>
                        Try again
                    </Button>
                </PublicCard>
            )}
        </PublicPage>
    );
}
