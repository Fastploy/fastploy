import { type PreviewCommentState, previewCommentBody } from "./environment-preview-comment.utils";

const sha = "1a2b3c4".padEnd(40, "0");
const state = (overrides: Partial<PreviewCommentState>): PreviewCommentState => ({
    sourceEnvironment: { name: "Production", slug: "production" },
    missingSecrets: [],
    deployment: null,
    url: "https://web.pr-12.acme.fastploy.app",
    ...overrides,
});
const deployment = (status: string, errorMessage: string | null = null) => ({ status, commitSha: sha, errorMessage });

it("names each Preview variable the preview waits for, and the command and dashboard place that set it", () => {
    const body = previewCommentBody(
        state({
            missingSecrets: [
                { service: "site", names: ["API_TOKEN"] },
                { service: "worker", names: ["QUEUE_KEY", "SENTRY_DSN"] },
            ],
            deployment: deployment("DEPLOYED"),
        }),
    );
    expect(body).toBe(
        [
            "**Fastploy Environment Preview**",
            "",
            "Waits for Preview variables before it deploys:",
            "",
            "- site: `API_TOKEN`",
            "- worker: `QUEUE_KEY`, `SENTRY_DSN`",
            "",
            "Set each one and the preview deploys by itself, without a new push. With the CLI:",
            "",
            "- `fastploy env set API_TOKEN --service site --preview --environment production`",
            "- `fastploy env set QUEUE_KEY --service worker --preview --environment production`",
            "- `fastploy env set SENTRY_DSN --service worker --preview --environment production`",
            "",
            "Or in Fastploy, open the service's App in Production, then Settings, Previews.",
        ].join("\n"),
    );
});

it("says how the preview's deployment stands, with its commit and address", () => {
    const line = (overrides: Partial<PreviewCommentState>) => previewCommentBody(state(overrides))?.split("\n\n")[1];
    expect(line({ deployment: deployment("PENDING") })).toBe("Deploying `1a2b3c4`.");
    expect(line({ deployment: deployment("DEPLOYING") })).toBe("Deploying `1a2b3c4`.");
    expect(line({ deployment: deployment("DEPLOYED") })).toBe(
        "Running `1a2b3c4` at https://web.pr-12.acme.fastploy.app",
    );
    expect(
        line({
            deployment: deployment("ERROR", 'site: The build failed.\npods "web-1" is forbidden'),
            url: "https://app.test/x",
        }),
    ).toBe("The deployment of `1a2b3c4` failed: site: The build failed. Details: https://app.test/x");
    expect(line({ deployment: deployment("ERROR"), url: undefined })).toBe("The deployment of `1a2b3c4` failed.");
    expect(line({ deployment: deployment("CANCELLED") })).toBe("The deployment of `1a2b3c4` was cancelled.");
    expect(line({ deployment: { status: "DEPLOYED", commitSha: null, errorMessage: null } })).toBe(
        "Running at https://web.pr-12.acme.fastploy.app",
    );
});

it("says nothing before the preview has a deployment or a plan to tell", () => {
    expect(previewCommentBody(state({}))).toBeUndefined();
    expect(previewCommentBody(state({ deployment: deployment("SOMETHING") }))).toBeUndefined();
});
