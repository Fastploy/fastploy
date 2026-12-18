import {
    IconAdjustmentsFilled as Adjustments,
    IconBoltFilled as Api,
    IconFileCodeFilled as FileCode,
    IconHistory as History,
    IconKeyFilled as Key,
    IconRefresh as Redeploy,
    IconTerminal2Filled as Terminal,
    IconWebhook as Webhook,
} from "@tabler/icons-react";
import type { ComponentType } from "react";
import type { DeploymentTrigger } from "@/shared/model/deployment-info.model";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Avatar } from "@/web/components/ui/avatar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { shortActor } from "./deployments.utils";

const TRIGGER_ICONS: Record<DeploymentTrigger, ComponentType<{ "aria-hidden"?: "true" }>> = {
    deploy: ProductIcon.deployment,
    redeploy: Redeploy,
    rollback: History,
    cancel: History,
    push: ProductIcon.commit,
    file: FileCode,
    cli: Terminal,
    api: Api,
    "deploy-hook": Webhook,
    vault: Key,
    settings: Adjustments,
};

/** What started a Deployment, as its icon. */
export function TriggerIcon({ trigger }: { trigger?: DeploymentTrigger }) {
    const Icon = trigger ? TRIGGER_ICONS[trigger] : undefined;
    return Icon ? <Icon aria-hidden="true" /> : null;
}

/** Who started a Deployment, as their avatar, named on hover. */
export function Actor({ name }: { name: string }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="inline-flex rounded-full">
                    <Avatar name={shortActor(name) ?? name} size="sm" />
                    <span className="sr-only">by {name}</span>
                </span>
            </TooltipTrigger>
            <TooltipContent>{name}</TooltipContent>
        </Tooltip>
    );
}
