import { appContracts } from "@/shared/contracts/app";
import CenteredPage from "@/web/components/custom/centered-page";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { useApiQuery } from "@/web/lib/api/use-api";
import { AuthNotice } from "../sign-in-footer";
import ForgotPasswordForm from "./forgot-password-form";

export default function ForgotPasswordPage() {
    const { data: options } = useApiQuery(appContracts.getSignInOptions);
    return (
        <CenteredPage
            mark={<FastployLogo className="size-6" />}
            title="Reset your password"
            description="Get a link to choose a new password."
        >
            {options &&
                (options.passwordReset ? (
                    <ForgotPasswordForm />
                ) : (
                    <AuthNotice message="Password resets aren't available yet." />
                ))}
        </CenteredPage>
    );
}
