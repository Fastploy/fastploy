import { notFound } from "@tanstack/react-router";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import {
    ButtonsSection,
    ChoicesSection,
    ContainersSection,
    FeedbackSection,
    FieldsSection,
    StatusSection,
} from "./gallery-sections";

/**
 * The component gallery: the primitives in each of their states, from fixed data, for the visual tests
 * (e2e/visual.spec.ts) and for looking them over while building. Only development and the e2e build (`yarn e2e:build`
 * sets VITE_FP_COMPONENT_GALLERY) serve it; elsewhere it is not found.
 */
export default function ComponentGalleryPage() {
    if (!import.meta.env.DEV && import.meta.env.VITE_FP_COMPONENT_GALLERY !== "true") throw notFound();
    return (
        <PageShell>
            <PageHeader title="Component gallery" description="Every primitive in each of its states." />
            <ButtonsSection />
            <FieldsSection />
            <ChoicesSection />
            <StatusSection />
            <FeedbackSection />
            <ContainersSection />
        </PageShell>
    );
}
