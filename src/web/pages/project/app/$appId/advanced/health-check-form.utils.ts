import type { UseFormReturn } from "react-hook-form";
import type { z } from "zod";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { HealthCheckModel, healthCheckZodModel } from "@/shared/model/health-check.model";
import { commandLine, commandWords, isCommandLine } from "@/shared/utils/command-words.utils";

export type HealthCheckForm = UseFormReturn<z.input<typeof healthCheckZodModel>, unknown, HealthCheckModel>;

export function getHealthCheckDefaults(app: AppExtendedModel): HealthCheckModel {
    return {
        appId: app.id,
        enabled: !!(app.healthChechHttpGetPath || app.healthCheckTcpPort || app.healthCheckCommand),
        probeType: getProbeType(app),
        execCommand: app.healthCheckCommand ?? "",
        startPeriodSeconds: app.healthCheckStartPeriodSeconds ?? 0,
        startIntervalSeconds: app.healthCheckStartIntervalSeconds ?? 5,
        path: app.healthChechHttpGetPath || undefined,
        httpPort: app.healthCheckHttpPort || undefined,
        scheme: app.healthCheckHttpScheme === "HTTPS" ? "HTTPS" : "HTTP",
        periodSeconds: app.healthCheckPeriodSeconds ?? 15,
        timeoutSeconds: app.healthCheckTimeoutSeconds ?? 5,
        failureThreshold: app.healthCheckFailureThreshold ?? 3,
        headers: JSON.parse(app.healthCheckHttpHeadersJson || "[]"),
        tcpPort: app.healthCheckTcpPort || undefined,
    };
}

/** Timing folds away unless the App changed it from the defaults. */
export function hasCustomTiming(app: AppExtendedModel) {
    const { periodSeconds, timeoutSeconds, failureThreshold, startPeriodSeconds, startIntervalSeconds } =
        getHealthCheckDefaults(app);
    return (
        periodSeconds !== 15 ||
        timeoutSeconds !== 5 ||
        failureThreshold !== 3 ||
        startPeriodSeconds !== 0 ||
        startIntervalSeconds !== 5
    );
}

function getProbeType(app: AppExtendedModel): HealthCheckModel["probeType"] {
    if (app.healthCheckCommand) return "EXEC";
    if (app.healthCheckTcpPort) return "TCP";
    return "HTTP";
}

export const healthManagedFields = {
    enabled: ["healthChechHttpGetPath", "healthCheckTcpPort", "healthCheckCommand"],
    probeType: ["healthChechHttpGetPath", "healthCheckTcpPort", "healthCheckCommand"],
    execCommand: ["healthCheckCommand"],
    startPeriodSeconds: ["healthCheckStartPeriodSeconds"],
    startIntervalSeconds: ["healthCheckStartIntervalSeconds"],
    path: ["healthChechHttpGetPath"],
    httpPort: ["healthCheckHttpPort"],
    tcpPort: ["healthCheckTcpPort"],
    scheme: ["healthCheckHttpScheme"],
    headers: ["healthCheckHttpHeadersJson"],
    periodSeconds: ["healthCheckPeriodSeconds"],
    timeoutSeconds: ["healthCheckTimeoutSeconds"],
    failureThreshold: ["healthCheckFailureThreshold"],
} satisfies Record<string, string[]>;

/** A stored command (a JSON array of words) as the line people type, or the text itself while it is not one. */
export function commandText(value: string | undefined) {
    try {
        const words: unknown = JSON.parse(value ?? "");
        if (Array.isArray(words) && words.every((word) => typeof word === "string")) return commandLine(words);
    } catch {
        // Not stored yet: the text as typed.
    }
    return value ?? "";
}

/** A typed command line as the JSON array of words the probe runs; text that does not split stays as typed. */
export function commandJson(text: string) {
    return isCommandLine(text) && text.trim() ? JSON.stringify(commandWords(text)) : text;
}
