import type { ComponentType } from "react";
import type { SectionProps } from "@llmide/screens/shell";

/** Used by builds without loop-kit; the feature is not registered in that profile. */
const ControllerUnavailable: ComponentType<SectionProps> = () => null;
export default ControllerUnavailable;
