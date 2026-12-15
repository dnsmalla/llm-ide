import type { ReactNode } from "react";
import type { SectionProps } from "@llmide/screens/shell";
import { NativeLoopScreen } from "./native/NativeLoopScreen.tsx";

export default function LoopScreen(props: SectionProps): ReactNode {
  return <NativeLoopScreen {...props} />;
}
