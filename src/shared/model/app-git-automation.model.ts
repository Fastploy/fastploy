import * as z from "zod";

const MAX_WATCH_PATHS = 50;

/** Pull request Previews kept per App, and Environment Previews per Stack, at once; newer pull requests wait until one closes. */
export const MAX_PREVIEWS = 5;

export const appGitAutomationZodModel = z.object({
    autoDeploy: z.boolean(),
    deployTrigger: z.enum(["PUSH", "TAG"]),
    /** One pattern per line in the form; stored as a list. */
    watchPaths: z
        .string()
        .default("")
        .refine((value) => toWatchPaths(value).length <= MAX_WATCH_PATHS, `Enter at most ${MAX_WATCH_PATHS} paths.`)
        .refine(
            (value) =>
                toWatchPaths(value).every(
                    (path) => path.length <= 256 && !path.startsWith("/") && !path.split("/").includes(".."),
                ),
            "Paths are relative to the repository root, like apps/web/**.",
        ),
});

export type AppGitAutomationModel = z.infer<typeof appGitAutomationZodModel>;

/** Previews are on while a Preview Environment is chosen; the switch only shows or clears the choice. */
export const appPreviewsZodModel = z
    .object({
        previewsEnabled: z.boolean(),
        previewEnvironmentId: z.string(),
    })
    .refine(({ previewsEnabled, previewEnvironmentId }) => !previewsEnabled || previewEnvironmentId.length > 0, {
        message: "Choose the Environment previews run in.",
        path: ["previewEnvironmentId"],
    });

export type AppPreviewsModel = z.infer<typeof appPreviewsZodModel>;

export function toWatchPaths(value: string) {
    return value
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
}
