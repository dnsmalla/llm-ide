import { Panel, Panels } from "../ui.tsx";
import RoutingSection from "./RoutingSection.tsx";
import ModelLimitsSection from "./ModelLimitsSection.tsx";
import LlmUpdatesSection from "./LlmUpdatesSection.tsx";

/** Models, routes and their caps are one place: routing chooses, limits bound it. New models and SDK releases come in here too. */
export default function ModelsGroup() {
  return (
    <Panels>
      <Panel title="Routing" wide><RoutingSection /></Panel>
      <Panel title="LLM updates"><LlmUpdatesSection /></Panel>
      <Panel title="Per-model limits"><ModelLimitsSection /></Panel>
    </Panels>
  );
}
