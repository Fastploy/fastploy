import { credentialsLeftBehind } from "./source-credentials.utils";

const stored = {
    gitUrl: "https://git.example.com/shop.git",
    gitUsername: "ci",
    gitToken: "stored-token",
    containerImageSource: "registry.example.com/shop:1",
    containerRegistryUsername: "ci",
    containerRegistryPassword: "stored-password",
};
const gitCleared = { gitUsername: null, gitToken: null };
const registryCleared = { containerRegistryUsername: null, containerRegistryPassword: null };

it.each([
    ["nothing about the source", {}, {}],
    ["another repository of the same host", { gitUrl: "https://git.example.com/blog.git" }, {}],
    ["another host", { gitUrl: "https://git.example.org/shop.git", gitUsername: "ci" }, gitCleared],
    ["another port", { gitUrl: "https://git.example.com:8443/shop.git" }, gitCleared],
    ["the same host without TLS", { gitUrl: "http://git.example.com/shop.git" }, gitCleared],
    [
        "another host, echoing the stored token",
        { gitUrl: "https://a.test/b.git", gitToken: "stored-token" },
        gitCleared,
    ],
    ["another host with its own token", { gitUrl: "https://a.test/b.git", gitToken: "typed" }, {}],
    ["SSH", { gitUrl: "git@git.example.com:shop.git" }, gitCleared],
    ["no repository", { gitUrl: null, gitToken: null }, gitCleared],
    ["another tag", { containerImageSource: "registry.example.com/shop:2" }, {}],
    ["an image of another registry", { containerImageSource: "registry.example.org/shop:1" }, registryCleared],
    ["an image of Docker Hub", { containerImageSource: "nginx" }, registryCleared],
    [
        "an image of another registry with its password",
        {
            containerImageSource: "registry.example.org/shop:1",
            containerRegistryPassword: "typed",
        },
        {},
    ],
])("clears the stored credentials a write of %s leaves behind", (_write, next, cleared) => {
    expect(credentialsLeftBehind(stored, next)).toEqual(cleared);
});
