import { ServiceException } from "../model/service.exception.model";
import {
    canonicalImage,
    imageDeploymentSource,
    imageName,
    looksLikeImageReference,
    parseImageReference,
    sameImageRepository,
    shortDigest,
    withImageOverride,
} from "./image-reference.utils";

const digest = `sha256:${"a".repeat(64)}`;

describe("parseImageReference", () => {
    it.each([
        ["nginx", { repository: "nginx" }],
        ["nginx:1.27-alpine", { repository: "nginx", tag: "1.27-alpine" }],
        ["ghcr.io/acme/web", { repository: "ghcr.io/acme/web" }],
        ["registry:5000/x/y", { repository: "registry:5000/x/y" }],
        ["registry:5000/x/y:old", { repository: "registry:5000/x/y", tag: "old" }],
        [`ghcr.io/acme/web@${digest}`, { repository: "ghcr.io/acme/web", digest }],
        [`ghcr.io/acme/web:v1@${digest}`, { repository: "ghcr.io/acme/web", tag: "v1", digest }],
        ["localhost/app", { repository: "localhost/app" }],
    ])("reads %s", (reference, parts) => {
        expect(parseImageReference(reference)).toEqual(parts);
    });

    it.each([
        "",
        "ghcr.io/Acme/web",
        "nginx:",
        "nginx:-bad",
        "a@b@c",
        "nginx@sha256:short",
        "ghcr.io/acme/web:v1 extra",
        "-bad.host/acme/web",
    ])("refuses %j", (reference) => {
        expect(parseImageReference(reference)).toBeUndefined();
    });
});

describe("withImageOverride", () => {
    it.each([
        ["ghcr.io/acme/web", "abc123", "ghcr.io/acme/web:abc123"],
        ["ghcr.io/acme/web:1.0", "abc123", "ghcr.io/acme/web:abc123"],
        [`ghcr.io/acme/web:1.0@${digest}`, "v2", "ghcr.io/acme/web:v2"],
        ["registry:5000/x/y:old", "v1.2.3", "registry:5000/x/y:v1.2.3"],
        ["ghcr.io/acme/web:1.0", `@${digest}`, `ghcr.io/acme/web@${digest}`],
        ["ghcr.io/acme/web", "ghcr.io/acme/web:abc", "ghcr.io/acme/web:abc"],
        ["ghcr.io/acme/web:1.0", `ghcr.io/acme/web:abc@${digest}`, `ghcr.io/acme/web:abc@${digest}`],
        ["ghcr.io/acme/web:1.0", "ghcr.io/acme/web", "ghcr.io/acme/web"],
        ["nginx:1.27", "docker.io/library/nginx:1.28", "nginx:1.28"],
        ["docker.io/acme/api", "acme/api:2", "docker.io/acme/api:2"],
        ["nginx", `_${"a".repeat(127)}`, `nginx:_${"a".repeat(127)}`],
    ])("points %s at %s", (image, wanted, expected) => {
        expect(withImageOverride(image, wanted)).toBe(expected);
    });

    it.each([
        ["ghcr.io/acme/web", "ghcr.io/evil/web:1", "ghcr.io/evil/web:1 is another repository than ghcr.io/acme/web."],
        ["ghcr.io/acme/web", "docker.io/acme/web:1", "is another repository than ghcr.io/acme/web"],
        ["nginx", "has:colon", "has:colon is another repository than nginx."],
        ["ghcr.io/acme/web", "-dash", "-dash is not an image tag, digest or reference."],
        ["ghcr.io/acme/web", ".hidden", "is not an image tag, digest or reference"],
        ["ghcr.io/acme/web", "", "is not an image tag, digest or reference"],
        // Too long for a tag, so it reads as a repository on Docker Hub.
        ["ghcr.io/acme/web", "a".repeat(129), "is another repository than ghcr.io/acme/web"],
        ["ghcr.io/acme/web", "@sha256:short", "is not an image tag, digest or reference"],
        ["Not An Image", "v1", "Not An Image is not an image reference."],
    ])("refuses to point %s at %j", (image, wanted, message) => {
        expect(() => withImageOverride(image, wanted)).toThrow(ServiceException);
        expect(() => withImageOverride(image, wanted)).toThrow(message);
    });
});

it("compares repositories whatever their tags, digests and Docker Hub spelling", () => {
    expect(sameImageRepository("nginx:1", `docker.io/library/nginx@${digest}`)).toBe(true);
    expect(sameImageRepository("ghcr.io/acme/web:1", "ghcr.io/acme/web")).toBe(true);
    expect(sameImageRepository("ghcr.io/acme/web", "ghcr.io/acme/api")).toBe(false);
    expect(sameImageRepository("ghcr.io/acme/web", "not valid")).toBe(false);
});

it("reads typed text as an image when it names a tag, a digest or a registry", () => {
    for (const text of [
        "nginx:alpine",
        " ghcr.io/acme/web:1 ",
        "ghcr.io/acme/web",
        `nginx@${digest}`,
        "localhost:5000/app",
    ])
        expect(looksLikeImageReference(text), text).toBe(true);
    for (const text of ["", "redis", "acme/web", "ClickHouse", "docmost wiki", "web:"])
        expect(looksLikeImageReference(text), text).toBe(false);
});

it("says what an image Deployment ran by its tag and short digest", () => {
    expect(imageDeploymentSource("ghcr.io/acme/web:0c0ffee", digest)).toEqual({
        tag: "0c0ffee",
        digest: "aaaaaaaaaaaa",
    });
    expect(imageDeploymentSource("ghcr.io/acme/web:1.4")).toEqual({ tag: "1.4", digest: undefined });
    expect(imageDeploymentSource(`nginx@${digest}`)).toEqual({ tag: undefined, digest: "aaaaaaaaaaaa" });
    expect(imageDeploymentSource("nginx")).toEqual({ tag: "latest", digest: undefined });
    // A full commit SHA in a tag reads like a short commit.
    expect(imageDeploymentSource(`ghcr.io/acme/web:main-be5b342${"c".repeat(33)}`).tag).toBe("main-be5b342");
    expect(shortDigest(digest)).toBe("aaaaaaaaaaaa");
});

describe("canonicalImage", () => {
    it("names Docker Hub's images in full and leaves full names as they are", () => {
        const digest = `@sha256:${"c".repeat(64)}`;
        expect(canonicalImage(`mysql:9.7${digest}`)).toBe(`docker.io/library/mysql:9.7${digest}`);
        expect(canonicalImage("acme/web")).toBe("docker.io/acme/web");
        expect(canonicalImage("index.docker.io/library/nginx:1")).toBe("docker.io/library/nginx:1");
        expect(canonicalImage(`ghcr.io/acme/web${digest}`)).toBe(`ghcr.io/acme/web${digest}`);
        expect(canonicalImage("localhost:5000/web:2")).toBe("localhost:5000/web:2");
        expect(canonicalImage("Not An Image")).toBe("Not An Image");
    });
});

it("names an App after its image's last path segment, without tag or digest", () => {
    expect(imageName("ghcr.io/acme/web:1.2")).toBe("web");
    expect(imageName(`redis@sha256:${"a".repeat(64)}`)).toBe("redis");
    expect(imageName("localhost:5000/api")).toBe("api");
    expect(imageName(":")).toBe("App");
});
