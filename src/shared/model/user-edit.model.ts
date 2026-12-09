import * as z from "zod";

export const userEditZodModel = z.strictObject({
    id: z.string().trim().optional(),
    email: z.string().trim().min(1),
    /** `admin`, or the id of the group the member joins. */
    access: z.string().trim().min(1, "Choose their access."),
});

export type UserEditModel = z.infer<typeof userEditZodModel>;
