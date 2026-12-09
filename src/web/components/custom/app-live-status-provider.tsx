import { useEffect } from "react";
import { appLiveStatusService } from "@/web/lib/services/app-live-status.service";

/** Mount once in the root layout so App live updates run on every page. */
export default function AppLiveStatusProvider() {
    useEffect(() => {
        const stopStream = () => appLiveStatusService.stop();
        const startStream = () => appLiveStatusService.start();

        startStream();
        window.addEventListener("pagehide", stopStream);
        window.addEventListener("pageshow", startStream);

        return () => {
            window.removeEventListener("pagehide", stopStream);
            window.removeEventListener("pageshow", startStream);
            stopStream();
        };
    }, []);

    return null;
}
