import CenteredPage from "@/web/components/custom/centered-page";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import ResetPasswordForm from "./reset-password-form";

export default function ResetPasswordPage() {
    return (
        <CenteredPage
            mark={<FastployLogo className="size-6" />}
            title="Choose a new password"
            description="Every session signs out once it changes."
        >
            <ResetPasswordForm />
        </CenteredPage>
    );
}
