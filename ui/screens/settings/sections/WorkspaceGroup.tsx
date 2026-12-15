import { Panel, Panels } from "../ui.tsx";
import { WorkspaceSection } from "./SimpleSections.tsx";
import { FeatureProfileSection } from "./FeatureProfileSection.tsx";
import BuildSection from "./BuildSection.tsx";

/** One workspace concern: the open project, its screen profile, and (for source checkouts) rebuilding with it. */
export default function WorkspaceGroup() {
  return (
    <Panels>
      <Panel title="Project" wide><WorkspaceSection /></Panel>
      <Panel title="Features"><FeatureProfileSection /></Panel>
      <Panel title="Build"><BuildSection /></Panel>
    </Panels>
  );
}
