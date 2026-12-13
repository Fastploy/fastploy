import * as z from "zod";
import { stringToNumber } from "@/shared/utils/zod.utils";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const hostnameZodModel = z
    .string()
    .trim()
    .toLowerCase()
    .transform((value) => value.replace(/\.$/, ""))
    .pipe(
        z
            .string()
            .min(1)
            .max(253)
            .refine(
                (value) => value.includes(".") && value.split(".").every((label) => dnsLabel.test(label)),
                "Enter a valid hostname, like www.example.com.",
            ),
    );

/** Normalized to start with a slash and end without one. */
export const pathPrefixZodModel = z
    .string()
    .trim()
    .transform((value) => `/${value.replace(/^\/+|\/+$/g, "")}`)
    .pipe(
        z
            .string()
            .max(200)
            .regex(/^\/[A-Za-z0-9._~\-/]*$/, "Use letters, digits and - . _ ~ / in the path.")
            .refine((value) => !value.includes("//"), "Remove empty path segments."),
    );

export const appDomainStatusZodModel = z.enum([
    "PENDING_VERIFICATION",
    "PENDING_DNS",
    "ISSUING_CERTIFICATE",
    "WAITING_FOR_DEPLOYMENT",
    "APP_STOPPED",
    "STARTING",
    "ACTIVE",
    "ERROR",
]);
export type AppDomainStatus = z.infer<typeof appDomainStatusZodModel>;

/** Plain HTTP reaches the Servers, which redirect to HTTPS, so a proxied hostname loops. */
export function cloudflareSslMessage(mode: "off" | "flexible") {
    return `Cloudflare SSL is set to ${mode === "off" ? "Off" : "Flexible"}. Set it to Full (strict) so HTTPS works.`;
}

/** `domainId` null means the platform domain. An empty subdomain means the domain itself. */
export const appDomainEditZodModel = z.object({
    subdomain: z
        .string()
        .trim()
        .toLowerCase()
        .refine(
            (value) => value === "" || value.split(".").every((label) => dnsLabel.test(label)),
            "Use letters, digits and hyphens, separated by dots.",
        ),
    domainId: z.string().nullable(),
    pathPrefix: pathPrefixZodModel.default("/"),
    port: stringToNumber.pipe(z.number().int().min(1).max(65_535)),
});
export type AppDomainEditModel = z.infer<typeof appDomainEditZodModel>;
