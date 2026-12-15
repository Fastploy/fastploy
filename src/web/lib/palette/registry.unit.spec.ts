import { IconBox } from "@tabler/icons-react";
import { type Me, permissionsOf } from "@/web/lib/permissions/use-permissions";
import "./commands";
import {
    createCommandRegistry,
    listCommands,
    type NavigationCommand,
    type PaletteMatches,
    shortcutHref,
} from "./registry";

const none = {
    manageOrganization: false,
    manageTeam: false,
    manageIntegrations: false,
    manageCompute: false,
    manageDomains: false,
    accessBackups: false,
    operator: null,
};
const meOf = (overrides: Partial<Me>): Me => ({
    user: { id: "user-1", email: "a@example.com", name: "A", twoFactorEnabled: false },
    organization: { id: "org-1", name: "Acme", role: "member" },
    organizations: [{ id: "org-1", name: "Acme" }],
    platformRole: null,
    can: none,
    projects: {},
    apps: {},
    ...overrides,
});
const owner = permissionsOf(
    meOf({
        can: {
            ...none,
            manageOrganization: true,
            manageTeam: true,
            manageIntegrations: true,
            manageCompute: true,
            manageDomains: true,
            accessBackups: true,
        },
        projects: { shop: { read: true, createApps: true, deleteApps: true, writeApps: true } },
    }),
);
/** Reads every App of Shop and deploys none of them. */
const member = permissionsOf(
    meOf({ projects: { shop: { read: true, createApps: false, deleteApps: false, writeApps: false } } }),
);

const api = {
    id: "app-api",
    name: "api",
    projectId: "shop",
    projectName: "Shop",
    environmentId: "env-1",
    environmentName: "production",
    sourceType: "GIT",
    sourceConfigured: true,
    deleting: false,
};
const matches: PaletteMatches = {
    projects: [
        { id: "shop", name: "Shop" },
        { id: "blog", name: "Blog" },
    ],
    apps: [api, { ...api, id: "app-web", name: "web" }],
    appDomains: [
        { hostname: "api.shop.example", appId: "app-api", appName: "api", projectId: "shop", environmentId: "env-1" },
        // One domain, its paths reaching two Apps.
        { hostname: "shop.example", appId: "app-api", appName: "api", projectId: "shop", environmentId: "env-1" },
        { hostname: "shop.example", appId: "app-web", appName: "web", projectId: "shop", environmentId: "env-1" },
    ],
    commits: [
        {
            sha: "a1b2c3d4e5f6",
            message: "Fix checkout\n\nLong body",
            appId: "app-api",
            appName: "api",
            projectId: "shop",
            environmentId: "env-1",
        },
    ],
    domains: [{ id: "domain-1", name: "shop.example" }],
};

const destination = (id: string, shortcut?: string): NavigationCommand => ({
    kind: "navigation",
    id,
    label: id,
    group: "Go to",
    icon: IconBox,
    href: `/${id}`,
    shortcut,
});

const idle = (_appId: string) => false;

const commandsOf = (permissions = owner, search = "", pathname = "/", isDeploying = idle) =>
    listCommands({ permissions, pathname, search, matches, isDeploying }).flatMap(({ commands }) => commands);

/** What the palette lists as "heading: label" lines. */
const listed = (permissions = owner, search = "", pathname = "/") =>
    listCommands({ permissions, pathname, search, matches, isDeploying: idle }).flatMap(({ heading, commands }) =>
        commands.map(({ label }) => `${heading}: ${label}`),
    );

describe("the registry", () => {
    it("refuses a shortcut or a command ID another area already has", () => {
        const registry = createCommandRegistry();
        registry.registerCommands("shell", { destinations: [destination("projects", "p")] });
        expect(() => registry.registerCommands("apps", { destinations: [destination("apps", "P")] })).toThrow(
            "The palette shortcut G then P is registered twice.",
        );
        expect(() => registry.registerCommands("apps", { destinations: [destination("projects")] })).toThrow(
            "The palette command projects is registered twice.",
        );
        expect(() =>
            registry.registerCommands("apps", { destinations: [destination("a", "x"), destination("b", "x")] }),
        ).toThrow("The palette shortcut G then X is registered twice.");
    });

    it("replaces an area's commands when it registers again", () => {
        const registry = createCommandRegistry();
        registry.registerCommands("shell", { destinations: [destination("projects", "p")] });
        registry.registerCommands("shell", { destinations: [destination("deployments", "p")] });
        expect(registry.shortcutHref("p", owner)).toBe("/deployments");
    });

    it("lists and opens only what the person may use", () => {
        const registry = createCommandRegistry();
        registry.registerCommands("compute", {
            destinations: [{ ...destination("compute", "c"), allowed: ({ can }) => can.manageCompute }],
            listed: () => [
                {
                    kind: "action",
                    id: "compute:new",
                    label: "Add Compute",
                    group: "Create",
                    icon: IconBox,
                    href: "/compute?new=1",
                    allowed: ({ can }) => can.manageCompute,
                },
            ],
        });
        const labels = (permissions = owner) =>
            registry
                .listCommands({ permissions, pathname: "/", search: "", matches, isDeploying: idle })
                .flatMap(({ commands }) => commands.map(({ id }) => id));
        expect(labels(owner)).toEqual(["compute:new", "compute"]);
        expect(labels(member)).toEqual([]);
        expect(registry.shortcutHref("c", owner)).toBe("/compute");
        expect(registry.shortcutHref("C", owner)).toBe("/compute");
        expect(registry.shortcutHref("c", member)).toBeUndefined();
        expect(registry.shortcutHref("z", owner)).toBeUndefined();
    });
});

describe("the dashboard's commands", () => {
    it("give each area a letter of its own, behind the permission that shows it in the sidebar", () => {
        const letters = [..."abcdefghijklmnopqrstuvwxyz"];
        const destinations = (permissions = owner) =>
            Object.fromEntries(
                letters.flatMap((key) => [[key, shortcutHref(key, permissions)]]).filter(([, href]) => href),
            );
        expect(destinations(owner)).toEqual({
            a: "/alerts",
            b: "/backups",
            c: "/compute",
            d: "/deployments",
            m: "/monitoring",
            n: "/domains",
            o: "/",
            p: "/projects",
            s: "/settings",
        });
        expect(destinations(member)).toEqual({
            a: "/alerts",
            d: "/deployments",
            m: "/monitoring",
            o: "/",
            p: "/projects",
            s: "/settings",
        });
    });

    it("lists actions, then destinations, then the objects the search route found", () => {
        expect(listed(owner)).toEqual([
            "Create: New Project",
            "Actions: Switch theme",
            "Go to: Overview",
            "Go to: Projects",
            "Go to: Deployments",
            "Go to: Builds",
            "Go to: Backups",
            "Go to: Compute",
            "Go to: Domains",
            "Go to: Monitoring",
            "Go to: Alerts",
            "Go to: Settings",
            "Go to: Documentation",
            "Settings: Account and security",
            "Settings: API keys",
            "Settings: CLI",
            "Settings: General",
            "Settings: Team",
            "Settings: Integrations",
            "Settings: Notifications",
            "Projects: Shop",
            "Apps: api",
            "Apps: web",
            "App domains: api.shop.example",
            "App domains: shop.example",
            "App domains: shop.example",
            "Commits: Fix checkout",
            "Domains: shop.example",
        ]);
    });

    it("leaves out for a Member what they may not open or do", () => {
        const lines = listed(member, "", "/shop/env-1/app-api");
        for (const line of [
            "Create: New Project",
            "Go to: Compute",
            "Go to: Backups",
            "Settings: Team",
            "Projects: Blog",
            "Domains: shop.example",
            "api: Deploy",
        ])
            expect(lines).not.toContain(line);
        expect(lines).toEqual(
            expect.arrayContaining(["Projects: Shop", "Apps: api", "api: Open logs", "Settings: Account and security"]),
        );
    });

    it("puts the App on screen first, and offers to deploy each App only once the person types", () => {
        expect(listed(owner, "", "/shop/env-1/app-api").slice(0, 4)).toEqual([
            "api: Deploy",
            "api: Open logs",
            "api: Variables",
            "api: Copy App ID",
        ]);
        expect(listed(owner).filter((line) => line.startsWith("Deploy:"))).toEqual([]);
        expect(listed(owner, "web")).toEqual(["Apps: web", "Deploy: Deploy web", "App domains: shop.example"]);
    });

    it("ranks the best match first and finds a commit by its full SHA", () => {
        expect(listed(owner, "dep")).toEqual(["Deploy: Deploy api", "Deploy: Deploy web", "Go to: Deployments"]);
        expect(listed(owner, "a1b2c3d4e5")).toEqual(["Commits: Fix checkout"]);
        expect(listed(owner, "settings").slice(0, 2)).toEqual(["Go to: Settings", "Settings: Account and security"]);
        expect(listed(member, "token")).toEqual(["Settings: API keys"]);
        expect(listed(member, "install")).toEqual(["Settings: CLI"]);
    });

    it("gives every command it lists an ID of its own, a domain reaching two Apps included", () => {
        for (const [search, pathname] of [
            ["", "/"],
            ["shop", "/shop/env-1/app-api"],
            ["a", "/shop/env-1/app-web"],
        ]) {
            const ids = commandsOf(owner, search, pathname).map(({ id }) => id);
            expect(new Set(ids).size).toBe(ids.length);
        }
        expect(
            commandsOf(owner, "shop.example")
                .filter(({ group }) => group === "App domains")
                .map(({ id, detail }) => [id, detail]),
        ).toEqual([
            ["domain:shop.example:app-api", "api"],
            ["domain:shop.example:app-web", "web"],
            ["domain:api.shop.example:app-api", "api"],
        ]);
    });

    it("lists a deploy that cannot run now disabled, with the reason the App's own Deploy button has", () => {
        const deploy = (app: Partial<typeof api>, isDeploying = idle) => {
            const only = { ...matches, apps: [{ ...api, ...app }] };
            return listCommands({
                permissions: owner,
                pathname: "/shop/env-1/app-api",
                search: "",
                matches: only,
                isDeploying,
            })[0]?.commands.find(({ id }) => id === "this-app:deploy")?.unavailable;
        };
        expect(deploy({})).toBeUndefined();
        expect(deploy({ sourceConfigured: false })).toBe("Choose a source first");
        expect(deploy({ deleting: true })).toBe("Being deleted");
        expect(deploy({}, (appId) => appId === "app-api")).toBe("Deploying now");
        expect(
            commandsOf(owner, "deploy", "/", (appId) => appId === "app-web")
                .filter(({ group }) => group === "Deploy")
                .map(({ label, unavailable }) => [label, unavailable]),
        ).toEqual([
            ["Deploy api", undefined],
            ["Deploy web", "Deploying now"],
        ]);
    });

    it("lists at most ten objects of a kind, and every action and destination", () => {
        const many = Array.from({ length: 14 }, (_, index) => ({ id: `p${index}`, name: `Project ${index}` }));
        const groups = listCommands({
            permissions: permissionsOf(
                meOf({
                    can: owner.can,
                    projects: Object.fromEntries(
                        many.map(({ id }) => [id, { read: true, createApps: true, deleteApps: true, writeApps: true }]),
                    ),
                }),
            ),
            pathname: "/",
            search: "",
            matches: { ...matches, projects: many, apps: [] },
            isDeploying: idle,
        });
        expect(groups.find(({ heading }) => heading === "Projects")?.commands).toHaveLength(10);
        expect(groups.find(({ heading }) => heading === "Go to")?.commands.length).toBeGreaterThan(10);
    });

    it("shows an operator the platform console", () => {
        const operator = permissionsOf(meOf({ can: { ...none, operator: "reader" } }));
        expect(listed(operator, "platform")).toEqual(["Go to: Platform console"]);
        expect(listed(member, "platform")).toEqual([]);
    });
});
