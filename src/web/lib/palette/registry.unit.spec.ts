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
    stacks: [],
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
            deploymentId: "dep-1",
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
    group: "Pages",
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
                    group: "Actions",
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
        expect(labels(owner)).toEqual(["compute", "compute:new"]);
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

    it("lists the objects the search route found, then the pages, then the actions", () => {
        expect(listed(owner)).toEqual([
            "Jump to: api",
            "Jump to: web",
            "Jump to: Shop",
            "App domains: api.shop.example",
            "App domains: shop.example",
            "App domains: shop.example",
            "Commits: Fix checkout",
            "Domains: shop.example",
            "Pages: Overview",
            "Pages: Projects",
            "Pages: Deployments",
            "Pages: Builds",
            "Pages: Backups",
            "Pages: Compute",
            "Pages: Domains",
            "Pages: Monitoring",
            "Pages: Alerts",
            "Pages: Settings",
            "Pages: Documentation",
            "Pages: Account and security",
            "Pages: API keys",
            "Pages: CLI",
            "Pages: General",
            "Pages: Team",
            "Pages: Integrations",
            "Pages: Notifications",
            "Actions: New Project",
            "Actions: Import Compose",
            "Actions: Link fastploy.yaml",
            "Actions: Switch theme",
        ]);
    });

    it("leaves out for a Member what they may not open or do", () => {
        const lines = listed(member, "", "/shop/env-1/app-api");
        for (const line of [
            "Actions: New Project",
            "Pages: Compute",
            "Pages: Backups",
            "Pages: Team",
            "Jump to: Blog",
            "Domains: shop.example",
            "api: Deploy",
        ])
            expect(lines).not.toContain(line);
        expect(lines).toEqual(
            expect.arrayContaining(["Jump to: Shop", "Jump to: api", "api: Open logs", "Pages: Account and security"]),
        );
    });

    it("puts the App on screen first, and offers to deploy each App only once the person types", () => {
        expect(listed(owner, "", "/shop/env-1/app-api").slice(0, 4)).toEqual([
            "api: Deploy",
            "api: Open logs",
            "api: Variables",
            "api: Copy App ID",
        ]);
        expect(listed(owner).filter((line) => line.startsWith("Actions: Deploy"))).toEqual([]);
        expect(listed(owner, "web")).toEqual(["Jump to: web", "Actions: Deploy web", "App domains: shop.example"]);
    });

    it("ranks the best match first and finds a commit by its full SHA", () => {
        expect(listed(owner, "dep")).toEqual(["Pages: Deployments", "Actions: Deploy api", "Actions: Deploy web"]);
        expect(listed(owner, "a1b2c3d4e5")).toEqual(["Commits: Fix checkout"]);
        expect(listed(owner, "settings").slice(0, 2)).toEqual(["Pages: Settings", "Pages: Account and security"]);
        expect(listed(member, "token")).toEqual(["Pages: API keys"]);
        expect(listed(member, "install")).toEqual(["Pages: CLI"]);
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
                .filter(({ id }) => id.startsWith("deploy:"))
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
        expect(groups.find(({ heading }) => heading === "Jump to")?.commands).toHaveLength(10);
        expect(groups.find(({ heading }) => heading === "Pages")?.commands.length).toBeGreaterThan(10);
    });

    it("offers the ways to make a Stack before there is one: on an Environment's page there, elsewhere in New Project", () => {
        const stackActions = (permissions = owner, pathname = "/", search = "stack") =>
            commandsOf(permissions, search, pathname)
                .filter(({ id }) => id.startsWith("stacks:"))
                .map((command) => [command.label, "href" in command ? command.href : undefined]);
        expect(stackActions(owner, "/shop/env-1/app-api/settings")).toEqual([
            ["Import Compose", "/shop/env-1?import=compose"],
            ["Link fastploy.yaml", "/shop/env-1?new=file"],
        ]);
        expect(stackActions(owner, "/shop/env-1")).toEqual(stackActions(owner, "/shop/env-1/stacks/stack-1"));
        const elsewhere = [
            ["Import Compose", "/projects?new=compose"],
            ["Link fastploy.yaml", "/projects?new=file"],
        ];
        for (const pathname of ["/", "/projects", "/deployments/dep-1", "/shop", "/gone/env-1"])
            expect(stackActions(owner, pathname)).toEqual(elsewhere);
        for (const search of ["Stacks", "docker compose", "fastploy.yaml", "infrastructure as code"])
            expect(stackActions(owner, "/", search)).toHaveLength(2);
        expect(stackActions(owner, "/", "github")).toEqual([elsewhere[1]]);

        // A Member adds Apps to the Projects they may, and makes no Project.
        const builder = permissionsOf(
            meOf({ projects: { shop: { read: true, createApps: true, deleteApps: false, writeApps: true } } }),
        );
        expect(stackActions(builder, "/shop/env-1")).toHaveLength(2);
        expect(stackActions(builder, "/")).toEqual([]);
        expect(stackActions(member, "/shop/env-1")).toEqual([]);
        expect(stackActions(member, "/")).toEqual([]);
    });

    it("shows an operator the platform console", () => {
        const operator = permissionsOf(meOf({ can: { ...none, operator: "reader" } }));
        expect(listed(operator, "platform")).toEqual(["Pages: Platform console"]);
        expect(listed(member, "platform")).toEqual([]);
    });
});
