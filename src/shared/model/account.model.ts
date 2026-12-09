import * as z from "zod";

export const profileNameZodModel = z.object({
    name: z.string().trim().min(1, "Enter your name.").max(80),
});
export type ProfileNameModel = z.infer<typeof profileNameZodModel>;

export const emailChangeZodModel = z.object({
    newEmail: z.string().trim().toLowerCase().email(),
});
export type EmailChangeModel = z.infer<typeof emailChangeZodModel>;

export const organizationNameZodModel = z.object({
    name: z.string().trim().min(1, "Enter a name.").max(64),
});
export type OrganizationNameModel = z.infer<typeof organizationNameZodModel>;
