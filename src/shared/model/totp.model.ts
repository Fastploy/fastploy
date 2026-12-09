import * as z from "zod";

export const totpZodModel = z.object({
    password: z.string().min(6),
    totp: z.string().trim(),
});

export type TotpModel = z.infer<typeof totpZodModel>;
