import { AppExtendedWriteZodModel } from "./app-extended.model";
import {
    ASSIGNED_PORT_MIN,
    appPublicPortEditZodModel,
    assignPublicPort,
    PUBLIC_PORT_MAX,
    publicPortConflict,
    publicPortProblem,
    RESERVED_PUBLIC_PORTS,
} from "./public-port-edit.model";

describe("the dashboard's form", () => {
    const parse = (publicPort: unknown) => appPublicPortEditZodModel.safeParse({ port: "8080", publicPort });

    it("takes an empty public port as a request for a free one", () => {
        for (const empty of ["", null, undefined]) expect(parse(empty).data?.publicPort).toBeUndefined();
    });

    it("takes a requested number from 1024 to 65535, every number in use today among them", () => {
        for (const port of ["1024", 30882, "32767", 65535]) expect(parse(port).data?.publicPort).toBe(Number(port));
    });

    it("refuses a number out of range or one of Fastploy's own, with the reason", () => {
        expect(parse("1023").error?.issues[0].message).toBe("Public port must be between 1024 and 65535.");
        expect(parse(65536).error?.issues[0].message).toBe("Public port must be between 1024 and 65535.");
        expect(parse("abc").error?.issues[0].message).toBe("Public port must be between 1024 and 65535.");
        expect(parse("5432").error?.issues[0].message).toBe(
            "Public port 5432 is one of Fastploy's own (22, 53, 80, 443, 5432, 6379, 6543, 27017, 51820). Choose another, or leave it empty for a free one.",
        );
    });
});

describe("REST API exposures", () => {
    const exposures = AppExtendedWriteZodModel.shape.publicPorts;

    it("validates them as the dashboard does, keeping the client's address off unless asked", () => {
        expect(exposures.parse([{ port: 30882, publicPort: 30882, protocol: "UDP" }])).toEqual([
            { port: 30882, publicPort: 30882, protocol: "UDP", keepClientAddress: false },
        ]);
        expect(exposures.parse([{ port: 7880 }])).toEqual([{ port: 7880, protocol: "TCP", keepClientAddress: false }]);
        expect(exposures.safeParse([{ port: 80, publicPort: 443 }]).error?.issues[0].message).toContain(
            "Public port 443 is one of Fastploy's own",
        );
        expect(exposures.safeParse([{ port: 80, publicPort: 30080, protocol: "SCTP" }]).error?.issues[0].message).toBe(
            "Protocol must be TCP or UDP.",
        );
        expect(exposures.safeParse([{ port: 0, publicPort: 30080 }]).success).toBe(false);
    });

    it("lets TCP and UDP of one number keep the client's address or not on their own", () => {
        expect(
            exposures.safeParse([
                { port: 1, publicPort: 30882, protocol: "TCP", keepClientAddress: true },
                { port: 1, publicPort: 30882, protocol: "UDP" },
            ]).success,
        ).toBe(true);
    });
});

describe("publicPortProblem", () => {
    it("names every reserved number and nothing else", () => {
        for (const port of RESERVED_PUBLIC_PORTS) expect(publicPortProblem(port)).toContain(`${port} is one of`);
        expect(publicPortProblem(8080)).toBeUndefined();
    });
});

describe("publicPortConflict", () => {
    const saving = { appId: "media", port: 30892, protocol: "UDP" };
    const held = (appId: string, protocol: string) => ({ appId, protocol });

    it("lets one App publish a number over TCP and UDP both, once each", () => {
        expect(publicPortConflict(saving, [])).toBeUndefined();
        expect(publicPortConflict(saving, [held("media", "TCP")])).toBeUndefined();
        expect(publicPortConflict(saving, [held("media", "UDP")])).toBe("This App already publishes 30892/UDP.");
    });

    it("refuses a number another App publishes, over either protocol", () => {
        expect(publicPortConflict(saving, [held("relay", "UDP")])).toBe(
            "Public port 30892/UDP is already in use by another App. Choose another, or leave it empty for a free one.",
        );
        expect(publicPortConflict(saving, [held("relay", "TCP")])).toBe(
            "Public port 30892 is already in use by another App over TCP. A public port belongs to one App, which may publish it over TCP and UDP both.",
        );
    });
});

describe("assignPublicPort", () => {
    it("picks at random from 10000 to 65535", () => {
        expect(assignPublicPort([], () => 0)).toBe(ASSIGNED_PORT_MIN);
        expect(assignPublicPort([], () => 0.999_999_9)).toBe(PUBLIC_PORT_MAX);
        const picked = assignPublicPort([]) ?? 0;
        expect(picked).toBeGreaterThanOrEqual(ASSIGNED_PORT_MIN);
        expect(picked).toBeLessThanOrEqual(PUBLIC_PORT_MAX);
    });

    it("skips the numbers the Compute holds and Fastploy's own, wrapping around", () => {
        const at = (port: number) => () => (port - ASSIGNED_PORT_MIN) / (PUBLIC_PORT_MAX - ASSIGNED_PORT_MIN + 1);
        expect(assignPublicPort([30000, 30001], at(30000))).toBe(30002);
        expect(assignPublicPort([], at(27017))).toBe(27018);
        expect(assignPublicPort([], at(51820))).toBe(51821);
        expect(assignPublicPort([65535], at(65535))).toBe(ASSIGNED_PORT_MIN);
    });

    it("answers undefined when every number is taken", () => {
        const every = Array.from({ length: PUBLIC_PORT_MAX - ASSIGNED_PORT_MIN + 1 }, (_, i) => ASSIGNED_PORT_MIN + i);
        expect(assignPublicPort(every)).toBeUndefined();
        expect(assignPublicPort(every.filter((port) => port !== 40000))).toBe(40000);
    });
});
