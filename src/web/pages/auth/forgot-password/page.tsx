import { appContracts } from "@/shared/contracts/app";
import {
    PublicBrand,
    PublicCard,
    PublicFooter,
    PublicIntro,
    PublicNotice,
    PublicPage,
    PublicTitle,
} from "@/web/components/custom/public-page";
import { useApiQuery } from "@/web/lib/api/use-api";
import ForgotPasswordForm from "./forgot-password-form";

export default function ForgotPasswordPage() {
    const { data: options } = useApiQuery(appContracts.getSignInOptions);
    return (
        <PublicPage title="Reset your password" width="narrow" footer={<PublicFooter />}>
            {options && (
                <PublicCard>
                    <PublicIntro>
                        <PublicBrand />
                        <PublicTitle title="Reset your password" lede="Get a link to choose a new password." />
                    </PublicIntro>
                    {options.passwordReset ? (
                        <ForgotPasswordForm />
                    ) : (
                        <PublicNotice message="Password resets aren't available yet." />
                    )}
                </PublicCard>
            )}
        </PublicPage>
    );
}
