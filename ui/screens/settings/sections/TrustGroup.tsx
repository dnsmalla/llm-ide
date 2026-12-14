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
    <div className="st-stack">
      <div className="st-stack"><span className="st-label">Tools</span><ToolPermissionsSection /></div>
      {remote ? <p className="st-note">Bypass and folder trust are local-computer controls and are hidden in this server mode.</p> : <>
        <BypassSkipSwitch />
        <div className="st-stack"><span className="st-label">Folder trust</span><TrustedFolders /></div>
      </>}
      <div className="st-stack"><span className="st-label">Extension sources</span><Allowlist /></div>
    </div>
  );
}
