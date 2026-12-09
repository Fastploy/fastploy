import { computeResilience } from "./compute-resilience.utils";

const servers = (up: number, down = 0) => [
    ...Array.from({ length: up }, () => ({ connected: true })),
    ...Array.from({ length: down }, () => ({ connected: false })),
];

it.each([
    [servers(0), 0, "No Servers yet", "neutral"],
    [servers(1), 0, "Runs on one Server", "neutral"],
    [servers(2), 1, "Survives losing 1 Server", "success"],
    [servers(3), 1, "Survives losing 1 Server", "success"],
    [servers(4), 2, "Survives losing 2 Servers", "success"],
    [servers(2, 1), 0, "1 of 3 Servers offline", "warning"],
    [servers(0, 2), 0, "Every Server is offline", "danger"],
    [servers(0, 1), 0, "The Server is offline", "danger"],
] as const)("answers %j with %i: %s", (reported, survives, title, tone) => {
    expect(computeResilience([...reported])).toMatchObject({ survives, title, tone });
});
