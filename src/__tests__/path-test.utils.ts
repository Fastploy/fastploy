import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { PathUtils } from "@/server/utils/path.utils";

/** Points PathUtils at a storage root of the calling spec file's own: files that share a worker thread run at once. */
export function mockPathUtilsForTests() {
    const testStorageRoot = path.join(os.tmpdir(), "fastploy-tests", `${process.pid}-${randomUUID()}`);
    const originalInternalDataRoot = Object.getOwnPropertyDescriptor(PathUtils, "internalDataRoot");
    const originalTempDataRoot = Object.getOwnPropertyDescriptor(PathUtils, "tempDataRoot");

    Object.defineProperty(PathUtils, "internalDataRoot", {
        configurable: true,
        get: () => path.join(testStorageRoot, "internal"),
    });

    Object.defineProperty(PathUtils, "tempDataRoot", {
        configurable: true,
        get: () => path.join(testStorageRoot, "tmp"),
    });
    return { originalInternalDataRoot, originalTempDataRoot };
}
