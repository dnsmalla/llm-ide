import { Panel, Panels } from "../ui.tsx";
import MemorySection from "./MemorySection.tsx";
import CodeGraphSection from "./CodeGraphSection.tsx";

/** Project memory and its graph are one surface: what exists, and when the host refreshes it. */
export default function MemoryGroup() {
  return (
    <Panels>
      <Panel title="Project memory"><MemorySection /></Panel>
      <Panel title="Code graph refresh"><CodeGraphSection /></Panel>
    </Panels>
  );
}
