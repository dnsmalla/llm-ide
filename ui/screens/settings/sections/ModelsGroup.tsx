import RoutingSection from "./RoutingSection.tsx";
import ModelLimitsSection from "./ModelLimitsSection.tsx";
import LlmUpdatesSection from "./LlmUpdatesSection.tsx";

/** Models, routes and their caps are one place: routing chooses, limits bound it. New models and SDK releases come in here too. */
export default function ModelsGroup() {
  return (
    <div className="st-stack">
      <RoutingSection />
      <div className="st-stack">
        <span className="st-label">LLM updates</span>
        <LlmUpdatesSection />
      </div>
      <div className="st-stack">
        <span className="st-label">Per-model limits</span>
        <ModelLimitsSection />
      </div>
    </div>
  );
}
