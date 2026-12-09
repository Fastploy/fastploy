import { createPipeline } from "@/api/pipeline";
import { appRoutes } from "./areas.generated";

/** `tools/api-areas.mjs` spreads each `<area>Routes` into `areas.generated.ts`, in file name order. */
export { appRoutes };

export const handleAppApiRequest = createPipeline({ surface: "app", routes: appRoutes });
