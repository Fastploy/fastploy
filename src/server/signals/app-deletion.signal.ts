import * as z from "zod";
import { defineSignal } from "./notify";

/** Wakes the worker's App deletion reconciler now rather than at its next minute. */
export const appDeletionSignal = defineSignal("fastploy_app_deletion", z.object({}));
