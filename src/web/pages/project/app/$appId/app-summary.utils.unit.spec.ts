import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import {
    alertForTab,
    primaryDomain,
    resourceLabel,
    type SummaryAlert,
    sourceLabel,
    summaryAlert,
} from "./app-summary.utils";

type AppDomain = AppExtendedModel["domains"][number];
const appDomain = (hostname: string, status: string) =>
    ({ hostname, pathPrefix: "/api", status }) as unknown as AppDomain;
const vaultLink = {
    vaultOrganizationName: "Acme",
    vaultProjectName: "shop",
    vaultEnvironmentName: "production",
    autoDeploy: false,
    latestVersion: 1,
    lastCheckedAt: null,
    lastError: null,
    disconnectedAt: null,
};

it("links the first live hostname, else the first", () => {
    expect(
        primaryDomain(
            createTestApp({
                domains: [appDomain("old.example.com", "PENDING"), appDomain("app.example.com", "ACTIVE")],
            }),
        ),
    ).toEqual({ label: "app.example.com", href: "https://app.example.com/api" });
    expect(primaryDomain(createTestApp({ domains: [appDomain("old.example.com", "PENDING")] }))?.label).toBe(
        "old.example.com",
    );
    expect(primaryDomain(createTestApp({ domains: [] }))).toBeUndefined();
});

it("names the branch of a Git App and the image of an image App or database", () => {
    expect(sourceLabel(createTestApp({ sourceType: "GITHUB", gitBranch: "main" }))).toBe("main");
    expect(sourceLabel(createTestApp({ sourceType: "CONTAINER", containerImageSource: "ghcr.io/acme/web:1.2" }))).toBe(
        "web:1.2",
    );
    expect(sourceLabel(createTestApp({ appType: "POSTGRES", containerImageSource: "postgres:17" }))).toBe(
        "postgres:17",
    );
    expect(
        sourceLabel(createTestApp({ appType: "REDIS", containerImageSource: "redis:8.10.1-alpine@sha256:bd999b5c" })),
    ).toBe("redis:8.10.1-alpine");
    expect(sourceLabel(createTestApp({ sourceType: "GITHUB", gitBranch: null }))).toBeUndefined();
});

it("adds the running Deployment's short commit to a Git App's branch, never to an image", () => {
    const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const running = { hash: sha, branch: "main" };
    expect(sourceLabel(createTestApp({ sourceType: "GITHUB", gitBranch: "main" }), running)).toBe("main@a1b2c3d");
    expect(sourceLabel(createTestApp({ sourceType: "GIT", gitBranch: null }), { hash: sha })).toBe("a1b2c3d");
    expect(
        sourceLabel(createTestApp({ sourceType: "CONTAINER", containerImageSource: "ghcr.io/acme/web:1.2" }), running),
    ).toBe("web:1.2");
});

it("names the branch the running Deployment was built from, not one the settings moved to since", () => {
    const sha = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
    const app = createTestApp({ sourceType: "GITHUB", gitBranch: "main" });
    expect(sourceLabel(app, { hash: sha, branch: "feature/search" })).toBe("feature/search@9f8e7d6");
});

it("shows the reservation, else the cap, in cores and MB or GB", () => {
    expect(resourceLabel(createTestApp({ cpuReservation: 500, memoryReservation: 512 }))).toBe("0.5 CPU · 512 MB");
    expect(resourceLabel(createTestApp({ cpuReservation: null, cpuLimit: 2000, memoryLimit: 1536 }))).toBe(
        "2 CPU · 1.5 GB",
    );
    expect(
        resourceLabel(
            createTestApp({ cpuReservation: null, cpuLimit: null, memoryReservation: null, memoryLimit: null }),
        ),
    ).toBeUndefined();
});

describe("summaryAlert", () => {
    const app = createTestApp({ domains: [] });
    const blocked = createTestApp({
        domains: [appDomain("app.example.com", "ACTIVE")],
        inboundTraffic: "DENY_ALL",
    });

    it("puts a failed deploy first, from the live status or the pending changes", () => {
        expect(summaryAlert({ app: blocked, failed: true, vaultLink: null })?.text).toBe("Last deploy failed.");
        expect(
            summaryAlert({ app, failed: false, vaultLink: null, undeployed: ["Variables", "Last deploy failed"] }),
        ).toMatchObject({ tone: "destructive", action: { tab: "deployments" } });
    });

    it("warns when inbound traffic rules block the domains, but not when they let the Internet in", () => {
        expect(summaryAlert({ app: blocked, failed: false, vaultLink: null })).toMatchObject({
            text: "Inbound traffic rules block your domains.",
            action: { label: "Fix", tab: "settings", section: "access" },
        });
        for (const inboundTraffic of ["ALLOW_ALL", "INTERNET_ONLY"])
            expect(summaryAlert({ app: { ...blocked, inboundTraffic }, failed: false, vaultLink: null })).toBe(
                undefined,
            );
    });

    it("then a broken Zeeli Vault link, then saved changes waiting for a deploy", () => {
        expect(
            summaryAlert({
                app,
                failed: false,
                vaultLink: { ...vaultLink, lastError: "Gone" },
                undeployed: ["Variables"],
            })?.text,
        ).toBe("Zeeli Vault link is broken.");
        expect(summaryAlert({ app, failed: false, vaultLink, undeployed: ["Variables", "Networking"] })).toEqual({
            tone: "default",
            text: "Saved, not deployed: Variables, Networking.",
        });
        expect(summaryAlert({ app, failed: false, vaultLink, undeployed: [] })).toBeUndefined();
    });

    it("says whether deploying the saved changes builds an App built from source", () => {
        const built = createTestApp({ domains: [], sourceType: "GITHUB" });
        const alert = (needsBuild?: boolean, target = built) =>
            summaryAlert({
                app: target,
                failed: false,
                vaultLink: null,
                undeployed: ["Zeeli Vault variables"],
                needsBuild,
            })?.text;
        expect(alert(false)).toBe("Saved, not deployed: Zeeli Vault variables. Deploys without a build.");
        expect(alert(true)).toBe("Saved, not deployed: Zeeli Vault variables. Needs a build.");
        expect(alert(undefined)).toBe("Saved, not deployed: Zeeli Vault variables.");
        // An image App never builds.
        expect(alert(false, app)).toBe("Saved, not deployed: Zeeli Vault variables.");
    });
});

describe("alertForTab", () => {
    const failed: SummaryAlert = {
        tone: "destructive",
        text: "Last deploy failed.",
        action: { label: "View", tab: "deployments" },
    };
    const vault: SummaryAlert = {
        tone: "warning",
        text: "Zeeli Vault link is broken.",
        action: { label: "Fix", tab: "variables" },
    };

    it("drops the button that opens the tab already open, and keeps it elsewhere", () => {
        expect(alertForTab(failed, "deployments")).toEqual({ ...failed, action: undefined });
        expect(alertForTab(failed, "overview")).toBe(failed);
        expect(alertForTab(undefined, "overview")).toBeUndefined();
    });

    it("leaves the broken Zeeli Vault link to the Variables tab, which says so itself", () => {
        expect(alertForTab(vault, "variables")).toBeUndefined();
        expect(alertForTab(vault, "settings")).toBe(vault);
    });
});

it("shortens a commit hash in an image tag, as the Deployments list does", () => {
    const image = "ghcr.io/zeeli-dev/web:main-be5b342cef62213ac22c93af6aa87e4de3ae70a4";
    expect(sourceLabel(createTestApp({ sourceType: "CONTAINER", containerImageSource: image }))).toBe(
        "web:main-be5b342",
    );
});
