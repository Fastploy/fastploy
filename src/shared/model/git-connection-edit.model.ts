import * as z from "zod";

export const gitConnectionEditZodModel = z.object({
    id: z.string().optional(),
    name: z.string().trim().min(1),
    provider: z.enum(["GITHUB", "GITLAB", "GENERIC"]),
    host: z.string().trim().min(1),
    username: z.string().trim().nullish(),
    token: z.string().trim().nullish(),
});

export type GitConnectionEditModel = z.infer<typeof gitConnectionEditZodModel>;
