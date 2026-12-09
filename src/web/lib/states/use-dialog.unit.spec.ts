// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import React from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { required } from "@/shared/utils/required.utils";
import { useDialog } from "./zustand.states";

describe("useDialog hook", () => {
    beforeEach(() => {
        useDialog.setState({
            isDialogOpen: false,
            content: null,
            resolvePromise: null,
            size: undefined,
        });
    });

    it("initializes with correct default state", () => {
        const { result } = renderHook(() => useDialog());

        expect(result.current.isDialogOpen).toBe(false);
        expect(result.current.content).toBe(null);
        expect(result.current.resolvePromise).toBe(null);
    });

    it("opens dialog with content and returns promise", async () => {
        const { result } = renderHook(() => useDialog());
        const testContent = React.createElement("div", null, "Test Content");

        let dialogPromise: Promise<unknown> | undefined;

        act(() => {
            dialogPromise = result.current.openDialog(testContent);
        });

        expect(result.current.isDialogOpen).toBe(true);
        expect(result.current.content).toBe(testContent);
        expect(result.current.resolvePromise).toBeTruthy();

        act(() => {
            result.current.closeDialog("test-result");
        });

        expect(result.current.isDialogOpen).toBe(false);
        expect(result.current.content).toBe(null);
        expect(result.current.resolvePromise).toBe(null);

        await expect(required(dialogPromise)).resolves.toBe("test-result");
    });

    it("closes dialog without result", async () => {
        const { result } = renderHook(() => useDialog());
        const testContent = React.createElement("div", null, "Test Content");

        let dialogPromise: Promise<unknown> | undefined;

        act(() => {
            dialogPromise = result.current.openDialog(testContent);
        });

        expect(result.current.isDialogOpen).toBe(true);

        act(() => {
            result.current.closeDialog();
        });

        expect(result.current.isDialogOpen).toBe(false);
        expect(result.current.content).toBe(null);

        await expect(required(dialogPromise)).resolves.toBeUndefined();
    });

    it("opens a second dialog after the first one closes", async () => {
        const { result } = renderHook(() => useDialog());
        const first = React.createElement("div", null, "Dialog 1");
        const second = React.createElement("span", null, "Dialog 2");
        let firstPromise: Promise<unknown> | undefined;
        let secondPromise: Promise<unknown> | undefined;

        act(() => {
            firstPromise = result.current.openDialog(first);
        });
        act(() => result.current.closeDialog("first"));
        act(() => {
            secondPromise = result.current.openDialog(second);
        });

        expect(result.current.isDialogOpen).toBe(true);
        expect(result.current.content).toBe(second);
        act(() => result.current.closeDialog({ id: 2 }));
        await expect(required(firstPromise)).resolves.toBe("first");
        await expect(required(secondPromise)).resolves.toEqual({ id: 2 });
    });

    it("opens dialog with size constraints", async () => {
        const { result } = renderHook(() => useDialog());
        const testContent = React.createElement("div", null, "Test Content");
        const size = { width: "90vw", maxWidth: "760px", maxHeight: "640px" };
        let closed: Promise<unknown> | undefined;

        act(() => {
            closed = result.current.openDialog(testContent, size);
        });

        expect(result.current.size).toEqual(size);
        act(() => result.current.closeDialog("done"));
        await expect(required(closed)).resolves.toBe("done");
    });
});
