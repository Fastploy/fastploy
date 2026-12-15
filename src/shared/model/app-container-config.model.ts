import * as z from "zod";
import { isCommandLine } from "@/shared/utils/command-words.utils";
import { stringToOptionalNumber } from "@/shared/utils/zod.utils";
import { stopGracePeriodZodModel, stopSignalZodModel } from "./stop-signal.model";

export const START_COMMAND_UNCLOSED = "Close every quote in the command, and escape a final backslash.";

export const appContainerConfigZodModel = z.object({
    startCommand: z.string().trim().refine(isCommandLine, START_COMMAND_UNCLOSED).nullish(),
    entrypoint: z.string().trim().refine(isCommandLine, START_COMMAND_UNCLOSED).nullish(),
    securityContextRunAsUser: stringToOptionalNumber,
    securityContextRunAsGroup: stringToOptionalNumber,
    securityContextFsGroup: stringToOptionalNumber,
    securityContextPrivileged: z.boolean().default(false),
    stopSignal: stopSignalZodModel.nullish(),
    stopGracePeriodSeconds: stopGracePeriodZodModel.nullish(),
});

export const preDeployStepZodModel = z.object({
    preDeployCommand: z.string().trim().max(4000, "Keep the command under 4,000 characters.").default(""),
    preDeployBackup: z.boolean().default(false),
});
export type PreDeployStepModel = z.infer<typeof preDeployStepZodModel>;
