import * as z from "zod";
import { commandLine } from "@/shared/utils/command-words.utils";
import { stringToOptionalNumber } from "@/shared/utils/zod.utils";
import { stopGracePeriodZodModel, stopSignalZodModel } from "./stop-signal.model";

export const appContainerConfigZodModel = z.object({
    containerCommand: z.string().trim().nullish(),
    containerArgs: z
        .array(
            z.object({
                value: z.string().trim(),
            }),
        )
        .optional(),
    securityContextRunAsUser: stringToOptionalNumber,
    securityContextRunAsGroup: stringToOptionalNumber,
    securityContextFsGroup: stringToOptionalNumber,
    securityContextPrivileged: z.boolean().default(false),
    stopSignal: stopSignalZodModel.nullish(),
    stopGracePeriodSeconds: stopGracePeriodZodModel.nullish(),
});

/**
 * A list command, from fastploy.yaml or Compose, wins over the typed one, so the field shows its words, quoted to split
 * back.
 */
export function containerCommandText(app: {
    containerCommand?: string | null;
    containerEntrypointJson?: string | null;
}) {
    if (app.containerEntrypointJson == null) return app.containerCommand ?? "";
    return commandLine(JSON.parse(app.containerEntrypointJson) as string[]);
}

export const preDeployStepZodModel = z.object({
    preDeployCommand: z.string().trim().max(4000, "Keep the command under 4,000 characters.").default(""),
    preDeployBackup: z.boolean().default(false),
});
export type PreDeployStepModel = z.infer<typeof preDeployStepZodModel>;
