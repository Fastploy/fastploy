import { type Contract, isContract } from "@/shared/api/contract";
import { appContracts } from "@/shared/contracts/app";
import { rawContracts } from "@/shared/contracts/raw";
import { v1Contracts } from "@/shared/contracts/v1";
import { appRoutes } from "./app";
import type { BoundRoute } from "./bind";
import { rawRoutes } from "./raw";
import { consumedParams } from "./resolvers";
import { v1Routes } from "./v1/api-index";

/** A path with its parameter names left out, so `/apps/:id` and `/apps/:appId` count as the same route. */
const shape = (path: string) => path.replace(/:\w+/g, ":");

/** A `GET` that declares one of these could change state from a link or a prefetch. */
const CHANGE_FIELDS = ["activity", "destructive", "stepUp", "invalidates"];
const changeFieldsOf = (contract: object) => CHANGE_FIELDS.filter((field) => field in contract);

const registries: { surface: Contract["surface"]; contracts: Contract[]; routes: BoundRoute[] }[] = [
    { surface: "app", contracts: Object.values(appContracts), routes: appRoutes },
    { surface: "v1", contracts: Object.values(v1Contracts), routes: v1Routes },
    { surface: "raw", contracts: Object.values(rawContracts), routes: rawRoutes },
];

describe.each(registries)("the $surface route registry", ({ surface, contracts, routes }) => {
    it("binds every contract once, in the registry's order, so none lacks a handler", () => {
        expect(routes.map(({ contract }) => `${contract.method} ${contract.path}`)).toEqual(
            contracts.map((contract) => `${contract.method} ${contract.path}`),
        );
        for (const [index, { contract }] of routes.entries()) expect(contract).toBe(contracts[index]);
        expect(new Set(contracts).size).toBe(contracts.length);
    });

    it("holds no two routes with the same method and path", () => {
        const keys = routes.map(({ contract }) => `${contract.method} ${shape(contract.path)}`);
        const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index);
        expect(duplicates).toEqual([]);
    });

    it("holds only contracts defineContract checked", () => {
        expect(routes.filter(({ contract }) => !isContract(contract)).map(({ contract }) => contract.path)).toEqual([]);
    });

    it(`puts every contract on the ${surface} surface`, () => {
        expect(contracts.filter((contract) => contract.surface !== surface).map(({ path }) => path)).toEqual([]);
    });

    it("binds every path parameter to the contract's resolver, or authorizes in the handler", () => {
        const unbound = contracts.flatMap((contract) => {
            // An operator route reaches every Organization: its handler loads what the path names, unscoped, and
            // answers 404 when it is missing.
            if (contract.access.kind === "inHandler" || contract.access.kind === "platform") return [];
            const consumed = consumedParams(contract.access);
            const named = Object.keys(contract.params?.shape ?? {});
            return named
                .filter((param) => !consumed.includes(param))
                .map((param) => `${contract.method} ${contract.path} ${param}`);
        });
        expect(unbound).toEqual([]);
    });

    it("changes nothing on a GET: no GET declares activity, destructive, stepUp or invalidates", () => {
        const changing = contracts
            .filter(({ method }) => method === "GET")
            .flatMap((contract) => changeFieldsOf(contract).map((field) => `GET ${contract.path} ${field}`));
        expect(changing).toEqual([]);
        expect(changeFieldsOf({ method: "GET", destructive: true, invalidates: () => [] })).toEqual([
            "destructive",
            "invalidates",
        ]);
    });

    it("records Activity for every destructive change and every Team change", () => {
        // An operator's change goes to the platform audit log, not to any one Organization's Activity.
        const recorded = (contract: Contract) => contract.access.kind !== "platform";
        const silent = contracts
            .filter((contract) => recorded(contract) && (contract.destructive || contract.path.startsWith("/team/")))
            .filter((contract) => !contract.activity)
            .map(({ method, path }) => `${method} ${path}`);
        expect(silent).toEqual([]);
    });

    it("lists the contracts that authorize in their handlers, for reviewers to read", () => {
        const inHandler = contracts.flatMap(({ method, path, access }) =>
            access.kind === "inHandler" ? [`${method} ${path}: ${access.reason}`] : [],
        );
        console.info(`${surface} contracts authorized in their handlers:\n${inHandler.join("\n") || "none"}`);
        expect(inHandler.every((line) => line.split(": ")[1]?.length)).toBe(true);
    });
});
