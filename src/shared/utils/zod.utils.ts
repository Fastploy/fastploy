import * as z from "zod";

function parseNumber(value: string | number | null | undefined): number | null {
    if (typeof value !== "string") return value ?? null;
    const parsed = parseFloat(value);
    return Number.isNaN(parsed) ? null : parsed;
}

function parseDate(value: string | Date | null | undefined): Date | null {
    if (typeof value !== "string") return value ?? null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export const stringToNumber = z
    .union([z.string(), z.number()])
    .transform(parseNumber)
    .refine((val) => typeof val === "number", {
        message: "Enter a number.",
    });

export const stringToOptionalNumber = z
    .union([z.string(), z.number(), z.null(), z.undefined()])
    .transform(parseNumber)
    .pipe(z.number().positive().nullable());

export const stringToOptionalDate = z
    .union([z.string(), z.date(), z.null(), z.undefined()])
    .transform(parseDate)
    .pipe(z.date().nullable());

export const stringToDate = z
    .union([z.string(), z.date()])
    .transform(parseDate)
    .refine((val) => val instanceof Date, {
        message: "Enter a date.",
    });
