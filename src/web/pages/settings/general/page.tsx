import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { GeneralSettings } from "./general-settings";

export default function GeneralSettingsPage() {
    return (
        <PageShell>
            <PageHeader title="General" />
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "General" }]} />
            <GeneralSettings />
        </PageShell>
    );
}
