import { isRequestedRebuild } from "./deployment-history.utils";

const entry = { forceBuild: true, image: null, trigger: "deploy", triggeredBy: "Alex" };

it("marks a rebuild only when a person asked for one", () => {
    // Rebuild and deploy in the dashboard, or forceRebuild from the CLI or the REST API.
    expect(isRequestedRebuild(entry)).toBe(true);
    expect(isRequestedRebuild({ ...entry, trigger: "cli" })).toBe(true);
    expect(isRequestedRebuild({ ...entry, forceBuild: false })).toBe(false);
    // Stack applies, pushes and Deploy hooks set the flag on every Deployment; Stacks name nobody.
    expect(isRequestedRebuild({ ...entry, trigger: "file", triggeredBy: null })).toBe(false);
    expect(isRequestedRebuild({ ...entry, trigger: "redeploy", triggeredBy: null })).toBe(false);
    expect(isRequestedRebuild({ ...entry, trigger: "push" })).toBe(false);
    expect(isRequestedRebuild({ ...entry, trigger: "deploy-hook", triggeredBy: null })).toBe(false);
    // An image deploy builds nothing.
    expect(isRequestedRebuild({ ...entry, trigger: "api", image: "ghcr.io/acme/web:2" })).toBe(false);
});
