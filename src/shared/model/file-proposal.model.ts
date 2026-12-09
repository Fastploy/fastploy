import * as z from "zod";

/**
 * What Fastploy did with a change to fastploy.yaml: opened a pull request, or (when its GitHub App cannot
 * write to the repository) points at GitHub's editor for the file, with the reason.
 */
export const fileProposalZodModel = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("pull-request"), url: z.string(), number: z.number().int() }),
    z.object({ kind: z.literal("edit"), url: z.string(), reason: z.string() }),
]);

export type FileProposal = z.infer<typeof fileProposalZodModel>;
