import * as z from "zod";
import { isStorableTime } from "@/shared/utils/storable-time.utils";

/** Formats protocol 1 uses in more than one message. */
export const timestampZodModel = z.iso
    .datetime({ offset: true })
    .refine((value) => isStorableTime(new Date(value)), "The year is not one Fastploy keeps.");
export const idZodModel = z.uuid();
/** A Fastploy record's ID that is not a UUID, such as an App's (`app-web-fe71e7f6`). */
export const recordIdZodModel = z.string().min(1).max(64);
export const shortTextZodModel = z.string().max(256);
export const detailZodModel = z.string().max(4000);
export const revisionZodModel = z.string().min(1).max(128);
export const versionZodModel = z.string().min(1).max(64);
export const sha256HexZodModel = z.string().regex(/^[a-f0-9]{64}$/);
export const serverNameZodModel = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/);
export const byteCountZodModel = z.number().int().min(0);
/** It names a file and a systemd unit on the Server. */
export const volumeNameZodModel = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/);
export const portZodModel = z.number().int().min(1).max(65535);

/** The Server's Ed25519 identity key: `ed25519:` and the 32-byte public key in unpadded base64url. */
export const identityKeyZodModel = z.string().regex(/^ed25519:[A-Za-z0-9_-]{43}$/);
/** The Server's X25519 sealing key, as an age recipient (Bech32, `age1…`). */
export const sealingKeyZodModel = z.string().regex(/^age1[02-9ac-hj-np-z]{58}$/);
/** A 64-byte Ed25519 signature in unpadded base64url. */
export const signatureZodModel = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
/** An age file in standard base64. Secrets cross the control plane and the session only this way. */
export const sealedZodModel = z
    .string()
    .max(65_536)
    .regex(/^YWdlLWVuY3J5cHRpb24ub3JnL3Yx[A-Za-z0-9+/]*={0,2}$/);
/** A WireGuard public key, 32 bytes in padded base64, as `wg` prints it. */
export const wireGuardKeyZodModel = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/);
export const cidrZodModel = z.union([z.cidrv4(), z.cidrv6()]);
export const addressOrCidrZodModel = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);
export const ipv4EndpointZodModel = z
    .string()
    .regex(
        /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d):(?:6553[0-5]|655[0-2]\d|65[0-4]\d{2}|6[0-4]\d{3}|[1-5]\d{4}|[1-9]\d{0,3})$/,
    );
