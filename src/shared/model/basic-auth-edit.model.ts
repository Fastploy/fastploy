import * as z from "zod";

export const basicAuthEditZodModel = z.object({
    id: z.string().nullish(),
    // The proxy reads `username:hash` lines, so a colon would cut the username short; fastploy.yaml has the same rule.
    username: z
        .string()
        .trim()
        .regex(/^[^\s:]{1,64}$/, "Use up to 64 characters, without spaces or colons."),
    // Not trimmed: visitors type the password exactly as saved.
    password: z.string().min(1),
    appId: z.string().min(1),
});
