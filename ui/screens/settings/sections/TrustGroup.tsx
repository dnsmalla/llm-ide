import { Panel, Panels } from "../ui.tsx";
import BypassSkipSwitch from "./BypassSkipSwitch.tsx";
import ToolPermissionsSection from "./ToolPermissionsSection.tsx";
import { Allowlist, TrustedFolders } from "./ExtensionsTrustSection.tsx";
import { useEnv } from "../context.tsx";

/** One security surface: what may run, where installs may come from, and the rules the user saved. */
export default function TrustGroup() {
  const { serverMode } = useEnv();
  // Folder trust and Bypass are backed by this computer's host, so a remote or SSH server hides them.
  const remote = serverMode === "remote" || serverMode === "ssh";
  return (
    <Panels>
      <Panel title="Tools"><ToolPermissionsSection /></Panel>
      {remote ? <Panel title="Bypass and folder trust"><p className="st-note">Bypass and folder trust are local-computer controls and are hidden in this server mode.</p></Panel> : <>
        <Panel title="Bypass"><BypassSkipSwitch /></Panel>
        <Panel title="Folder trust"><TrustedFolders /></Panel>
      </>}
      <Panel title="Extension sources"><Allowlist /></Panel>
    </Panels>
  );
}
