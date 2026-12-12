import { IconAt, IconClock, IconKey, IconKeyboard, IconShieldLock, IconUser } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { SettingsSections } from "@/web/components/custom/settings-sections";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import EmailChangeCard from "./email-change-card";
import KeyboardShortcutsCard from "./keyboard-shortcuts-card";
import ProfileNameCard from "./profile-name-card";
import ProfilePasswordChange from "./profile-password-change";
import TimeZoneCard from "./time-zone-card";
import ToTpSettings from "./totp-settings";

export default function AccountPage() {
    return (
        <PageShell>
            <PageHeader title="Account and security" />
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "Account and security" }]} />
            <AccountSections />
        </PageShell>
    );
}

/** The person from `/me`, and whether email changes are available from `/account`. */
function AccountSections() {
    const { me } = usePermissions();
    const { data: account, error } = useApiQuery(appContracts.getAccount);
    if (error && !account) return <ErrorBlock presentation={presentFailure(error)} />;
    if (!me || !account) return <Skeleton className="h-40 w-full max-w-2xl" />;
    const { user } = me;
    return (
        <SettingsSections
            filterable={false}
            sections={[
                {
                    id: "name",
                    mergeHeading: true,
                    title: "Name",
                    icon: <IconUser />,
                    content: <ProfileNameCard name={user.name} />,
                },
                {
                    id: "email",
                    mergeHeading: true,
                    title: "Email",
                    icon: <IconAt />,
                    content: <EmailChangeCard email={user.email} emailAvailable={account.emailAvailable} />,
                },
                {
                    id: "time-zone",
                    mergeHeading: true,
                    title: "Time zone",
                    icon: <IconClock />,
                    content: <TimeZoneCard />,
                },
                {
                    id: "keyboard-shortcuts",
                    mergeHeading: true,
                    title: "Keyboard shortcuts",
                    icon: <IconKeyboard />,
                    content: <KeyboardShortcutsCard />,
                },
                {
                    id: "password",
                    mergeHeading: true,
                    title: "Password",
                    icon: <IconKey />,
                    content: <ProfilePasswordChange />,
                },
                {
                    id: "two-factor",
                    mergeHeading: true,
                    title: "Two-factor authentication",
                    icon: <IconShieldLock />,
                    content: <ToTpSettings totpEnabled={user.twoFactorEnabled} />,
                },
            ]}
        />
    );
}
