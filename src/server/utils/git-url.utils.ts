import { ServiceException } from "@/shared/model/service.exception.model";

export function authenticatedHttpsGitUrl(gitUrl: string, username: string, token: string): string {
    const url = new URL(gitUrl);
    if (url.protocol !== "https:") throw new Error("Authenticated Git URLs must use HTTPS.");
    url.username = username;
    url.password = token;
    return url.toString();
}

export function assertGitCredentialDestination(gitUrl: string, connectionHost: string): void {
    const destination = new URL(gitUrl);
    const configured = new URL(`https://${connectionHost}`);
    if (
        destination.protocol !== "https:" ||
        destination.host !== configured.host ||
        destination.username ||
        destination.password
    ) {
        throw new ServiceException("Git Connection host does not match the repository URL.");
    }
}
