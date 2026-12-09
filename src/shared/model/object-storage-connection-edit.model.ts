import * as z from "zod";

export const objectStorageConnectionEditZodModel = z.object({
    id: z.string().optional(),
    name: z.string().trim().min(1),
    endpoint: z.string().trim().min(1),
    bucketName: z.string().trim().min(1),
    region: z.string().trim().min(1),
    usePathStyle: z.boolean().default(true),
    storageClass: z.string().trim().optional(),
    /** An IAM role to assume with a session policy, so each credential Fastploy mints reaches one folder. */
    roleArn: z
        .string()
        .trim()
        .regex(/^(arn:[\w+=,.@:/-]+)?$/, "Enter the role's ARN, like arn:aws:iam::123456789012:role/fastploy.")
        .optional(),
    accessKeyId: z.string().trim(),
    secretKey: z.string().trim(),
});

export type ObjectStorageConnectionEditModel = z.input<typeof objectStorageConnectionEditZodModel>;
