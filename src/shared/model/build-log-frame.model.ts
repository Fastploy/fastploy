import * as z from "zod";

export const buildLogFrameSchema = z.object({
    text: z.string(),
    offset: z.number().int().nonnegative(),
});
