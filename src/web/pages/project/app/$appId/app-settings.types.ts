import type { AppPageView, AppSettingsView } from "@/shared/contracts/app/apps";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";

export type AppSettingsProps = {
    app: AppExtendedModel;
    readonly: boolean;
};

/** What every tab of an App reads: the App's page, its settings, and what the person may do. */
export type AppTabProps = Omit<AppPageView, "projectApps"> &
    Partial<Pick<AppPageView, "projectApps">> &
    AppSettingsView & { readonly: boolean; canDelete: boolean };
