import { IconTerminal2 } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import CenteredPage from "@/web/components/custom/centered-page";
import { Card, CardContent } from "@/web/components/ui/card";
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
    if (!login.data) return null;
    const { pending } = login.data;
    return (
        <CenteredPage
            icon={IconTerminal2}
            title="Sign in to the Fastploy CLI"
            description={
                pending ? `${pending.deviceName} wants access to your account.` : "Enter the code your terminal shows."
            }
        >
            <Card className="w-full">
                <CardContent className="pt-6">
                    {pending ? (
                        <DeviceApproval
                            userCode={pending.userCode}
                            organizationName={pending.organizationName}
                            projects={pending.projects}
                        />
                    ) : (
                        <DeviceCodeForm invalid={!!code} />
                    )}
                </CardContent>
            </Card>
        </CenteredPage>
    );
}
