import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { driftOf } from "./remotedialer-drift.mjs";

const directories = [];
afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A module directory with these files. */
function module(files) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "remotedialer-drift-"));
    directories.push(directory);
    mkdirSync(path.join(directory, "metrics"));
    for (const [file, content] of Object.entries(files)) {
        if (content !== undefined) writeFileSync(path.join(directory, file), content);
    }
    return directory;
}

const upstream = {
    "dialer.go": "package remotedialer // dialer\n",
    "session.go": "package remotedialer // session\n",
    "connection.go": "package remotedialer // writes to the WebSocket\n",
    "wsconn.go": "package remotedialer // locks each write\n",
    "readbuffer.go": "package remotedialer // logs past MaxBuffer\n",
    "session_test.go": "package remotedialer // a test\n",
    "metrics/session_manager.go": "package metrics\n",
    "go.mod": "module github.com/rancher/remotedialer\n",
    LICENSE: "Apache License 2.0\n",
};
const copy = {
    ...Object.fromEntries(Object.entries(upstream).filter(([file]) => !file.endsWith("_test.go"))),
    "readbuffer.go": "package remotedialer // closes past MaxUnread with ErrUnreadLimit\n",
    "session.go": "package remotedialer // defer s.conn.Send()()\n",
    "connection.go": "package remotedialer // conn.WriteData(c, deadline, data)\n",
    "wsconn.go": "package remotedialer // sender: newSender(conn)\n",
    "sender.go": "package remotedialer // the one writer\n",
    "README.md": "# remotedialer v0.6.2, with two changes\n",
};

describe("remotedialer-drift", () => {
    it("finds nothing in a copy that is upstream with its two changes", () => {
        expect(driftOf(module(upstream), module(copy))).toEqual([]);
    });

    it("names every file that drifted, went missing, lost the change or is the copy's only", () => {
        const drifted = module({
            ...copy,
            "dialer.go": "package remotedialer // edited\n",
            "metrics/session_manager.go": undefined,
            "extra.go": "package remotedialer\n",
            "README.md": undefined,
            "sender.go": undefined,
        });
        expect(driftOf(module(upstream), drifted)).toEqual([
            "dialer.go differs from upstream.",
            "metrics/session_manager.go is missing from the copy.",
            "extra.go is in the copy only.",
            "README.md, which is the copy's own, is missing.",
            "sender.go, which is the copy's own, is missing.",
        ]);
        const unchanged = module({ ...copy, "readbuffer.go": upstream["readbuffer.go"] });
        expect(driftOf(module(upstream), unchanged)).toEqual(["readbuffer.go lost its change: it is upstream's."]);
        const otherChange = module({ ...copy, "readbuffer.go": "package remotedialer // something else\n" });
        expect(driftOf(module(upstream), otherChange)).toEqual([
            "readbuffer.go differs from upstream without ErrUnreadLimit.",
        ]);
        const missing = module(Object.fromEntries(Object.entries(copy).filter(([file]) => file !== "go.mod")));
        expect(driftOf(module(upstream), missing)).toEqual(["go.mod is missing from the copy."]);
    });
});
