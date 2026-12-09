import * as z from "zod";
import { idZodModel, recordIdZodModel, sealedZodModel, timestampZodModel } from "./formats";

/** What an S3 client signs with. `sessionToken` is null for a bucket's own key, which never expires. */
export const storageKeyZodModel = z.strictObject({
    accessKeyId: z.string().min(1).max(256),
    secretAccessKey: z.string().min(1).max(256),
    sessionToken: z.string().min(1).max(8192).nullable(),
});

/**
 * Each credential serves one consumer (the registry, or one database's WAL stream, `subject` naming the Continuous
 * PostgreSQL policy) and one key prefix, sealed to this Server. The Agent keeps the last document on disk, so consumers
 * go on with the control plane away until a credential expires. `registry` is set on the one Server that runs the
 * Compute's registry.
 */
export const storageCredentialsZodModel = z.strictObject({
    credentials: z
        .array(
            z.strictObject({
                id: idZodModel,
                consumer: z.enum(["REGISTRY", "WAL"]),
                subject: recordIdZodModel,
                bucket: z.string().min(3).max(255),
                endpoint: z.url({ protocol: /^https?$/ }).max(2048),
                region: z.string().min(1).max(64),
                pathStyle: z.boolean(),
                prefix: z
                    .string()
                    .min(2)
                    .max(1024)
                    .regex(/^[^/].*\/$/),
                expiresAt: timestampZodModel.nullable(),
                sealedKey: sealedZodModel,
            }),
        )
        .max(256),
    registry: z
        .strictObject({
            image: z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/),
            sealedKey: sealedZodModel,
            redeployedAt: timestampZodModel.nullable(),
        })
        .nullable(),
});
export type AgentStorageCredentials = z.infer<typeof storageCredentialsZodModel>;
