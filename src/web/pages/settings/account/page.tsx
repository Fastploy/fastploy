import { useEffect } from "react";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { SectionsLoading } from "../settings-loading";
import { SetHead, SetSection } from "../settings-parts";
import ApiKeysSection from "./api-keys-section";
import KeyboardShortcutsRow from "./keyboard-shortcuts-card";
import ProfileSection from "./profile-name-card";
import ProfilePasswordChange from "./profile-password-change";
import TimeZoneRow from "./time-zone-card";
import ToTpSettings from "./totp-settings";

export default function AccountPage() {
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "Account and security" }]} />
            <SetHead title="Account and security" />
            <AccountSections />
        </>
    );
}

/**
 * The person from `/me`, whether email changes are available from `/account`, and their API keys in the active
 * Organization.
 */
function AccountSections() {
    const { me } = usePermissions();
    const { data: account, error, refetch } = useApiQuery(appContracts.getAccount);
    const { data: keys, error: keysError, refetch: refetchKeys } = useApiQuery(appContracts.listApiKeys);
    const ready = Boolean(me && account && keys);
    useOpenFromLink(ready);
    if (error && !account) return <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} />;
    if (!me || !account) return <SectionsLoading sections={4} />;
    const { user } = me;
    return (
        <>
            {/* Keyed by the person, so a new sign-in starts from their own name. */}
            <ProfileSection key={user.id} name={user.name} email={user.email} emailAvailable={account.emailAvailable} />
            <SetSection id="preferences" title="Preferences" description="Only for you.">
                <TimeZoneRow />
                <KeyboardShortcutsRow />
            </SetSection>
            <SetSection id="sign-in" title="Sign-in" description="Password and two-factor authentication.">
                <ProfilePasswordChange />
                <ToTpSettings totpEnabled={user.twoFactorEnabled} />
            </SetSection>
            {keys ? (
                <ApiKeysSection apiKeys={keys.apiKeys} projects={keys.projects} />
            ) : keysError ? (
                <SetSection id="api-keys" title="API keys" wide>
                    <ErrorBlock presentation={presentFailure(keysError)} onRetry={refetchKeys} />
                </SetSection>
            ) : (
                <SectionsLoading sections={1} rows={2} />
            )}
        </>
    );
}

/** A link to a section, such as the CLI page's to `#api-keys`, scrolls to it once the sections are on the page. */
function useOpenFromLink(ready: boolean) {
    useEffect(() => {
        const id = window.location.hash.slice(1);
        if (!ready || !id) return;
        document.getElementById(id)?.scrollIntoView({ block: "start" });
    }, [ready]);
}
