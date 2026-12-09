/// <reference types="vite/client" />

interface ImportMetaEnv {
    /** "true" in the build the visual tests run against, which serves /dev/gallery and /dev/reference. */
    readonly VITE_FP_COMPONENT_GALLERY?: string;
}
