import type { AlertKind } from "@prisma/client";
import * as z from "zod";

export const USAGE_ALERT_KINDS = [
    "SERVER_CPU_HIGH",
    "SERVER_MEMORY_HIGH",
    "SERVER_DISK_HIGH",
    "APP_CPU_HIGH",
    "APP_MEMORY_HIGH",
    "APP_SERVER_ERRORS",
    "APP_SLOW_RESPONSES",
] as const satisfies readonly AlertKind[];

export type UsageAlertKind = (typeof USAGE_ALERT_KINDS)[number];

/** Usage history keeps minute rows for an hour, so no window can be longer. */
export const MAX_USAGE_ALERT_MINUTES = 60;

type UsageAlertSpec = {
    /** What the setting watches, in the settings list. */
    label: string;
    /** The level's unit: a percentage, or seconds of response time. */
    unit: "%" | "s";
    /** What the level is a share of, after the number. */
    of: string;
    min: number;
    max: number;
    defaults: { enabled: boolean; threshold: number; minutes: number };
};

/**
 * Every usage Alert and its default. A Server's levels are shares of what it has; an App's CPU and memory are
 * shares of its own limits, so an App without one is never judged; its errors and slow responses need at least
 * MIN_REQUESTS requests in the window, so a few unlucky requests to a quiet App do not alert.
 */
export const USAGE_ALERTS: Record<UsageAlertKind, UsageAlertSpec> = {
    SERVER_CPU_HIGH: {
        label: "Server CPU",
        unit: "%",
        of: "of its CPU",
        min: 10,
        max: 100,
        defaults: { enabled: true, threshold: 90, minutes: 10 },
    },
    SERVER_MEMORY_HIGH: {
        label: "Server memory",
        unit: "%",
        of: "of its memory",
        min: 10,
        max: 100,
        defaults: { enabled: true, threshold: 90, minutes: 10 },
    },
    SERVER_DISK_HIGH: {
        label: "Server disk",
        unit: "%",
        of: "of its disk",
        min: 10,
        max: 100,
        defaults: { enabled: true, threshold: 85, minutes: 5 },
    },
    APP_CPU_HIGH: {
        label: "App CPU",
        unit: "%",
        of: "of its CPU limit",
        min: 10,
        max: 100,
        defaults: { enabled: true, threshold: 90, minutes: 10 },
    },
    APP_MEMORY_HIGH: {
        label: "App memory",
        unit: "%",
        of: "of its memory limit",
        min: 10,
        max: 100,
        defaults: { enabled: true, threshold: 90, minutes: 5 },
    },
    APP_SERVER_ERRORS: {
        label: "Failing requests",
        unit: "%",
        of: "of requests failing with 5xx",
        min: 0.1,
        max: 100,
        defaults: { enabled: true, threshold: 5, minutes: 5 },
    },
    APP_SLOW_RESPONSES: {
        label: "Slow responses",
        unit: "s",
        of: "for the 95th percentile",
        min: 0.05,
        max: 60,
        defaults: { enabled: true, threshold: 2, minutes: 10 },
    },
};

/** Requests an App must get within the window before its errors or response times can alert. */
export const MIN_REQUESTS = 20;

const usageAlertRuleZodModel = z
    .object({
        kind: z.enum(USAGE_ALERT_KINDS),
        enabled: z.boolean(),
        threshold: z.number(),
        minutes: z.number().int().min(1).max(MAX_USAGE_ALERT_MINUTES),
    })
    .superRefine(({ kind, threshold }, context) => {
        const { min, max, unit } = USAGE_ALERTS[kind];
        if (threshold < min || threshold > max) {
            context.addIssue({
                code: "custom",
                path: ["threshold"],
                message: `Between ${min} and ${max}${unit === "%" ? "%" : " s"}`,
            });
        }
    });

export const usageAlertSettingsZodModel = z.object({ rules: z.array(usageAlertRuleZodModel) });

export type UsageAlertRuleModel = z.infer<typeof usageAlertRuleZodModel>;
export type UsageAlertSettingsModel = z.infer<typeof usageAlertSettingsZodModel>;

/** The Organization's rules in the fixed order, its saved ones over the defaults. */
export function usageAlertRules(saved: UsageAlertRuleModel[]): UsageAlertRuleModel[] {
    return USAGE_ALERT_KINDS.map(
        (kind) => saved.find((rule) => rule.kind === kind) ?? { kind, ...USAGE_ALERTS[kind].defaults },
    );
}
