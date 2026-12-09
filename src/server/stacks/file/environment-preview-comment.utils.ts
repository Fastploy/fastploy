export type PreviewCommentState = {
    sourceEnvironment: { name: string; slug: string };
    missingSecrets: { service: string; names: string[] }[];
    deployment: { status: string; commitSha: string | null; errorMessage: string | null } | null;
    url: string | undefined;
};

const HEADING = "**Fastploy Environment Preview**";
const short = (sha: string | null) => (sha ? ` \`${sha.slice(0, 7)}\`` : "");

/** Names only, never a value. */
export function previewCommentBody(state: PreviewCommentState): string | undefined {
    if (state.missingSecrets.length) return waitingBody(state);
    const { deployment, url } = state;
    if (!deployment) return undefined;
    const commit = short(deployment.commitSha);
    // Later lines of an error hold what the Compute said; the dashboard keeps them under "Technical details".
    const reason = deployment.errorMessage?.split("\n")[0];
    const lines: Record<string, string> = {
        PENDING: `Deploying${commit}.`,
        DEPLOYING: `Deploying${commit}.`,
        DEPLOYED: url ? `Running${commit} at ${url}` : `Running${commit}.`,
        ERROR: `The deployment of${commit} failed${reason ? `: ${reason}` : "."}${url ? ` Details: ${url}` : ""}`,
        CANCELLED: `The deployment of${commit} was cancelled.`,
    };
    const line = lines[deployment.status];
    return line && `${HEADING}\n\n${line}`;
}

function waitingBody({ sourceEnvironment, missingSecrets }: PreviewCommentState) {
    const command = (service: string, name: string) =>
        `\`fastploy env set ${name} --service ${service} --preview --environment ${sourceEnvironment.slug}\``;
    return [
        HEADING,
        "",
        "Waits for Preview variables before it deploys:",
        "",
        ...missingSecrets.map(({ service, names }) => `- ${service}: ${names.map((name) => `\`${name}\``).join(", ")}`),
        "",
        "Set each one and the preview deploys by itself, without a new push. With the CLI:",
        "",
        ...missingSecrets.flatMap(({ service, names }) => names.map((name) => `- ${command(service, name)}`)),
        "",
        `Or in Fastploy, open the service's App in ${sourceEnvironment.name}, then Settings, Previews.`,
    ].join("\n");
}
