import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { SetHead } from "../settings-parts";
import { GeneralSettings } from "./general-settings";

export default function GeneralSettingsPage() {
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "General" }]} />
            <SetHead title="General" />
            <GeneralSettings />
        </>
    );
}
