import type { PaletteContext, PaletteMatches } from "../registry";

/**
 * Why an App cannot deploy now, as its page's Deploy button is disabled for the same reasons: it has no source yet,
 * it is being deleted, or a Deployment is under way. Undefined when it can.
 */
export function deployBlocker(app: PaletteMatches["apps"][number], isDeploying: PaletteContext["isDeploying"]) {
    if (app.deleting) return "Being deleted";
    if (!app.sourceConfigured) return "Choose a source first";
    if (isDeploying(app.id)) return "Deploying now";
    return undefined;
}
