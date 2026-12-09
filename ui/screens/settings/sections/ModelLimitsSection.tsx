// Settings home for the per-user model chain and caps (formerly only a modal on Auto Tasks).
import { ModelLimitsPanel } from "#auto-task/ModelLimitsPanel.tsx";

export default function ModelLimitsSection() {
  return <ModelLimitsPanel embedded onClose={() => undefined} />;
}
