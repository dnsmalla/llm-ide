import { Panel, Panels } from "../ui.tsx";
import ServerSection from "./ServerSection.tsx";
import AgentSdkSection from "./AgentSdkSection.tsx";

/** The core and its agent engine are one backend concern: keep the SDK version beside the server controls. */
export default function ServerGroup() {
  return (
    <Panels>
      <Panel title="Backend"><ServerSection /></Panel>
      <Panel title="Claude Agent SDK"><AgentSdkSection /></Panel>
    </Panels>
  );
}
