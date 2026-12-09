import { Outlet } from "@tanstack/react-router";
import { SettingsFrame } from "./settings-frame";

export default function SettingsLayout() {
    return (
        <SettingsFrame>
            <Outlet />
        </SettingsFrame>
    );
}
