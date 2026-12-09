import { notFound } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { AppSettingsScreen } from "../app-settings-screen";
import { CanvasScreen } from "../canvas-screen";
import { ComputeScreen } from "../compute-screen";
import { DeploymentsScreen } from "../deployments-screen";
import { OverviewScreen } from "../overview-screen";

const SCREENS: Record<string, ComponentType> = {
    overview: OverviewScreen,
    canvas: CanvasScreen,
    "app-settings": AppSettingsScreen,
    deployments: DeploymentsScreen,
    compute: ComputeScreen,
};

/** Five reference screens, drawn from fixed data. Like the component gallery, only development and the e2e build serve them. */
export default function ReferenceScreenPage({ screen }: { screen: string }) {
    const Screen = Object.hasOwn(SCREENS, screen) ? SCREENS[screen] : undefined;
    if ((!import.meta.env.DEV && import.meta.env.VITE_FP_COMPONENT_GALLERY !== "true") || !Screen) throw notFound();
    return <Screen />;
}
