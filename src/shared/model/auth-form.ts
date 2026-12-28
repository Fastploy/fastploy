import * as z from "zod";
import { profileNameZodModel } from "./account.model";

export const authFormInputSchemaZod = z.object({
    email: z.string().trim().email(),
    password: z.string().trim().min(1),
});
export type AuthFormInputSchema = z.infer<typeof authFormInputSchemaZod>;

const newPasswordZod = z.string().trim().min(12);

export const registgerFormInputSchemaZod = authFormInputSchemaZod
    .extend({
        /** The name the person's team sees, which Account and security changes later. */
        name: profileNameZodModel.shape.name,
        password: newPasswordZod,
        confirmPassword: z.string().trim(),
        /** Names the new Organization; empty keeps the name derived from the email. */
        organizationName: z.string().trim().max(64).optional(),
        /** Where sign-in leads once the account exists, such as the invitation it was created for. */
        callbackURL: z.string().max(2048).optional(),
    })
    .refine((input) => input.password === input.confirmPassword, {
        message: "Passwords do not match.",
        path: ["confirmPassword"],
    });
export type RegisterFormInputSchema = z.infer<typeof registgerFormInputSchemaZod>;

export const createOrganizationInputSchemaZod = z.object({
    /** Empty keeps the name derived from the email. */
    organizationName: z.string().trim().max(64).optional(),
});
export type CreateOrganizationInputSchema = z.infer<typeof createOrganizationInputSchemaZod>;

export const twoFaInputSchemaZod = z.object({
    twoFactorCode: z.string().length(6),
});
export type TwoFaInputSchema = z.infer<typeof twoFaInputSchemaZod>;

/** One of the codes shown when two-factor authentication was set up, such as `aB3dE-9xYz1`. */
export const backupCodeInputSchemaZod = z.object({
    backupCode: z.string().trim().min(1, "Enter a backup code."),
});
export type BackupCodeInputSchema = z.infer<typeof backupCodeInputSchemaZod>;

export const passwordResetRequestInputSchemaZod = authFormInputSchemaZod.pick({ email: true });
export type PasswordResetRequestInputSchema = z.infer<typeof passwordResetRequestInputSchemaZod>;

export const passwordResetInputSchemaZod = z
    .object({
        newPassword: newPasswordZod,
        confirmNewPassword: z.string().trim(),
    })
    .refine((input) => input.newPassword === input.confirmNewPassword, {
        message: "Passwords do not match.",
        path: ["confirmNewPassword"],
    });
export type PasswordResetInputSchema = z.infer<typeof passwordResetInputSchemaZod>;
