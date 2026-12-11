import { registryHostForImage } from "./registry-host.utils";

/** An App's source addresses, and what it signs in to them with. */
type SourceCredentials = {
    gitUrl?: string | null;
    gitUsername?: string | null;
    gitToken?: string | null;
    containerImageSource?: string | null;
    containerRegistryUsername?: string | null;
    containerRegistryPassword?: string | null;
};

/** The server an App's Git token goes to; none for SSH, which signs in with the deploy key. */
function gitHost(gitUrl: string) {
    if (!URL.canParse(gitUrl)) return undefined;
    const { protocol, origin } = new URL(gitUrl);
    return protocol === "https:" || protocol === "http:" ? origin : undefined;
}

const CREDENTIALS = {
    git: { address: "gitUrl", hostOf: gitHost, username: "gitUsername", secret: "gitToken" },
    registry: {
        address: "containerImageSource",
        hostOf: registryHostForImage,
        username: "containerRegistryUsername",
        secret: "containerRegistryPassword",
    },
} as const;

type Kind = keyof typeof CREDENTIALS;

/** Whether the App's repository or image moves to another host than the one its stored credential is for. */
export function leavesCredentialHost(kind: Kind, stored: SourceCredentials, next: SourceCredentials) {
    const { address, hostOf } = CREDENTIALS[kind];
    const host = (value: string | null | undefined) => (value?.trim() ? hostOf(value.trim()) : undefined);
    return next[address] !== undefined && host(next[address]) !== host(stored[address]);
}

/**
 * What a write clears of an App's stored credentials: those of a host it leaves without naming new ones, since whoever
 * edits the App may not read them, and the next host would receive them.
 */
export function credentialsLeftBehind(stored: SourceCredentials, next: SourceCredentials) {
    const cleared: Partial<Record<"gitUsername" | "gitToken" | `containerRegistry${"Username" | "Password"}`, null>> =
        {};
    for (const kind of ["git", "registry"] as const) {
        const { username, secret } = CREDENTIALS[kind];
        const given = next[secret] && next[secret] !== stored[secret];
        if (given || !leavesCredentialHost(kind, stored, next)) continue;
        cleared[username] = null;
        cleared[secret] = null;
    }
    return cleared;
}
