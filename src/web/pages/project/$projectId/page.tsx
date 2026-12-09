import { useProjectRoute } from "@/web/lib/hooks/use-project-route";
import AppContent from "../app/$appId/app-content";
import ProjectCanvas from "./project-canvas";

/**
 * An Environment's route: its canvas, with the App the route names in the canvas's panel, the only place an App opens.
 * The canvas lists only the Apps of the Environment the person may read, so an App of another Project or Environment,
 * or one deleted meanwhile, opens the canvas without its panel. Without an Environment in the path, the canvas opens
 * the Project's default one.
 */
export default function EnvironmentPage() {
    const { projectId = "", environmentId, appId } = useProjectRoute();
    return (
        <ProjectCanvas
            projectId={projectId}
            environmentId={environmentId}
            appId={appId}
            appContent={appId && <AppContent key={appId} appId={appId} />}
        />
    );
}
