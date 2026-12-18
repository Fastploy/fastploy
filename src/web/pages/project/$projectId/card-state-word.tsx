import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { isConfiguredSource } from "@/shared/utils/git-source.utils";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import { StatusWord } from "@/web/components/custom/status-word";

/**
 * A card's settled state, the same on the canvas and the phone's list: a new App without a source asks for one, and
 * every other state is the shared status reader's, Not deployed for an App never deployed.
 */
export function CardStateWord({ app, isNew }: { app: AppExtendedModel; isNew: boolean }) {
    if (isNew && !isConfiguredSource(app)) return <StatusWord tone="warn">Choose a source</StatusWord>;
    return <AppStatusIndicator appId={app.id} showLabel neverDeployed={isNew} appearance="word" />;
}
