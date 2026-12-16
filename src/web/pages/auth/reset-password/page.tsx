import {
    PublicBrand,
    PublicCard,
    PublicFooter,
    PublicIntro,
    PublicPage,
    PublicTitle,
} from "@/web/components/custom/public-page";
import ResetPasswordForm from "./reset-password-form";

export default function ResetPasswordPage() {
    return (
        <PublicPage title="Choose a new password" width="narrow" footer={<PublicFooter />}>
            <PublicCard>
                <PublicIntro>
                    <PublicBrand />
                    <PublicTitle title="Choose a new password" lede="Every session signs out once it changes." />
                </PublicIntro>
                <ResetPasswordForm />
            </PublicCard>
        </PublicPage>
    );
}
