import * as z from "zod";
import { sha256HexZodModel } from "./formats";

/** The address ranges of the countries a security.desired item blocks; `hash` is its countryRangesHash. */
export const agentCountryRangesZodModel = z.strictObject({
    hash: sha256HexZodModel,
    ranges: z.record(z.string().regex(/^[A-Z]{2}$/), z.array(z.string().min(1).max(100))),
});

export const COUNTRY_RANGES_ARTIFACT = /^country-ranges\.([a-f0-9]{64})$/;

export const SEALED_ARTIFACT = /^sealed\.([a-f0-9]{64})$/;

/** Not empty, printable, without `=`. */
const variableNameZodModel = z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^=\p{Cc}]+$/u);

/**
 * Variables in order, file mounts (absolute path, permission bits, base64 content) and the image pull credential. It
 * never travels or rests in plain text: the control plane seals it to each Server's key.
 */
export const sealedBundleZodModel = z.strictObject({
    variables: z.array(z.strictObject({ name: variableNameZodModel, value: z.string().regex(/^[^\0]*$/) })),
    files: z.array(
        z.strictObject({
            path: z
                .string()
                .regex(/^\/./)
                .refine((value) => !/(^|\/)\.\.?(\/|$)|\/\/|\/$/.test(value) && !/^\/\.fastploy(\/|$)/.test(value)),
            mode: z.number().int().min(0).max(0o7777),
            content: z.base64(),
        }),
    ),
    registry: z
        .strictObject({ host: z.string().min(1).max(255), username: z.string(), password: z.string() })
        .nullable(),
});
export type SealedBundle = z.infer<typeof sealedBundleZodModel>;
