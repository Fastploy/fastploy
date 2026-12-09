import { ReplicaLogCursor } from "./replica-log-cursor";

it("replays a boundary second without duplicating lines or dropping identical new lines", () => {
    const cursor = new ReplicaLogCursor();
    const first = "2026-09-20T10:00:00.123456789Z repeated\n";
    expect(cursor.resume()).toBeUndefined();
    expect(cursor.append(first + first)).toBe(first + first);
    expect(cursor.resume()).toBe("2026-09-20T10:00:00Z");
    expect(cursor.append(`2026-09-20T10:00:00.1Z older\n${first}${first}${first}`)).toBe(first);
    expect(cursor.append("2026-09-20T10:00:01Z new\n")).toBe("2026-09-20T10:00:01Z new\n");
});

it("retains fragmented text until the record completes and replays interrupted fragments", () => {
    const cursor = new ReplicaLogCursor();
    expect(cursor.append("2026-09-20T10:00:")).toBe("");
    expect(cursor.append("00Z snow ☃\npartial")).toBe("2026-09-20T10:00:00Z snow ☃\n");
    cursor.resume();
    expect(cursor.append("2026-09-20T10:00:00Z snow ☃\n2026-09-20T10:00:01Z complete\n")).toBe(
        "2026-09-20T10:00:01Z complete\n",
    );
    expect(cursor.append("[Fastploy] Waiting\n")).toBe("[Fastploy] Waiting\n");
});
