// Settings → Server & Backend → Remote server → Deploy (Phase 2). The host owns SSH, the secret
// env file and the health check; this card only shows the plan, the blockers and the typed-domain
// confirmation. No secret is ever rendered or stored here.
import { useState, type ReactNode } from "react";
import { useEnv, useModel, useStore } from "../context.tsx";
import { Button, ErrorText } from "../ui.tsx";
import { Form } from "@llmide/ui-kit";
import type { RemoteServerConfig } from "../host.ts";
import { canDeploy, deployReady, describeDeployCode, RemoteDeployModel, type DeployIo } from "../remote-deploy-model.ts";
import { AgentSdkModel, busyNote } from "../app-model.ts";

export default function RemoteDeployCard({ config }: { config: RemoteServerConfig }): ReactNode {
  const { host, client } = useEnv();
  const available = Boolean(host.remoteDeployPlan && host.remoteDeployBootstrap && host.remoteDeployRun && host.remoteDeployLock && host.remoteDeployRollback);
  const m = useModel(() => new RemoteDeployModel({
    plan: (t, d, a) => host.remoteDeployPlan!(t, d, a),
    bootstrap: (t) => host.remoteDeployBootstrap!(t),
    run: (t, id, c) => host.remoteDeployRun!(t, id, c),
    lock: (t) => host.remoteDeployLock!(t),
    rollback: (t, f) => host.remoteDeployRollback!(t, f),
  } as DeployIo, () => config));
  const s = useStore(m);
  const [version, setVersion] = useState("");
  const [updateConfirm, setUpdateConfirm] = useState("");
  const [ops, setOps] = useState<{ busy: string | null; note: string | null; error: string | null; logs: string; diag: string }>({ busy: null, note: null, error: null, logs: "", diag: "" });
  const [forceBusy, setForceBusy] = useState(false);
  const [uninstallConfirm, setUninstallConfirm] = useState("");
  const sdk = useModel(() => new AgentSdkModel(client));
  // R-034 #17: update/rollback restart the only core process; refuse while a turn or Loop is live
  // unless the operator explicitly forces it. The busy counts come from GET /kb/agent-sdk.
  const idleOrForced = async (): Promise<boolean> => {
    if (forceBusy) return true;
    const busy = await sdk.checkBusy();
    if (busy && busy.total > 0) {
      setOps({ busy: null, note: null, error: busyNote(busy), logs: ops.logs, diag: ops.diag });
      return false;
    }
    return true;
  };
  const target = { host: config.host.trim(), port: config.port, user: config.user.trim(), keyPath: config.keyPath.trim() };
  const run = async (what: "update" | "backup" | "logs" | "diag" | "uninstall", purge = false) => {
    setOps({ busy: what, note: null, error: null, logs: ops.logs, diag: ops.diag });
    try {
      if (what === "update") { if (!host.remoteUpdate) throw new Error("Update needs the desktop host."); if (!(await idleOrForced())) return; await host.remoteUpdate(target, version, updateConfirm, config.hubUrl, forceBusy); }
      else if (what === "backup") { if (!host.remoteBackupNow) throw new Error("Backup needs the desktop host."); await host.remoteBackupNow(target); }
      else if (what === "diag") { if (!host.remoteDiagnostics) throw new Error("Diagnostics need the desktop host."); const d = await host.remoteDiagnostics(target); setOps({ busy: null, note: null, error: null, logs: ops.logs, diag: `service ${d.service}; disk ${d.diskFreeMb} MB; version ${d.version ?? "?"}; last backup ${d.lastBackup ?? "none"}${typeof d.lastBackupAgeSec === "number" ? ` (${Math.round(d.lastBackupAgeSec / 3600)} h ago)` : ""}; health ${d.health ?? "unreachable"}` }); return; }
      else if (what === "logs") { if (!host.remoteLogs) throw new Error("Logs need the desktop host."); setOps({ busy: null, note: null, error: null, logs: await host.remoteLogs(target, 200), diag: ops.diag }); return; }
      else {
        if (!host.remoteUninstall) throw new Error("Uninstall needs the desktop host.");
        if (uninstallConfirm !== config.host) throw new Error("The hostname did not match; nothing was removed.");
        await host.remoteUninstall(target, uninstallConfirm, purge);
      }
      setOps({ busy: null, note: what === "update" ? `Updated to ${version}.` : what === "backup" ? "Backup started." : "Hub removed; data kept.", error: null, logs: ops.logs, diag: ops.diag });
    } catch (e) { setOps({ busy: null, note: null, error: e instanceof Error ? e.message : "The operation failed.", logs: ops.logs, diag: ops.diag }); }
  };
  if (!available) return <p className="st-hint">Deploy needs the desktop host.</p>;
  if (!deployReady(config)) return <p className="st-hint">Enter and save the host, SSH user and private key path first.</p>;

  return (
    <div className="st-note" role="group" aria-label="Deploy the hub">
      <span className="st-label">Deploy the hub</span>
      <p className="st-hint">The deploy adds a dedicated service user and installs the hub as a background service on the server, generates its secrets, and serves it over HTTPS through nginx. An existing hub is backed up first. Nothing changes until you confirm.</p>
      <Form onSubmit={() => void m.preflight()}>
        <label className="st-field">
          <span className="st-label">Hub domain</span>
          <input className="st-input" value={s.domain} onChange={(e) => m.setDomain(e.currentTarget.value)} placeholder="hub.example.com" spellCheck={false} />
          <span className="st-hint">The certificate must already exist for this name (certbot).</span>
        </label>
        <label className="st-row">
          <input type="checkbox" checked={s.reviewAck} onChange={(e) => m.setReviewAck(e.currentTarget.checked)} />
          <span>External security review completed or explicitly accepted for this public hub</span>
        </label>
        <div className="st-row">
          <Button type="submit" disabled={s.phase === "planning" || s.phase === "deploying" || !s.reviewAck}>{s.phase === "planning" ? "Checking…" : "Run preflight"}</Button>
          <Button disabled={s.phase === "bootstrapping" || s.phase === "deploying"} onClick={() => void m.bootstrapHelper()}>{s.phase === "bootstrapping" ? "Installing…" : "Install helper"}</Button>
        </div>
      </Form>
      {s.bootstrap && !s.bootstrap.installed ? <p className="st-hint" role="alert">{s.bootstrap.command}</p> : null}
      {s.plan ? (
        <div className="st-stack">
          <p className="st-hint">{s.plan.blockers.length ? `Cannot deploy yet: ${s.plan.blockers.map(describeDeployCode).join("; ")}.` : "Nothing blocks this deploy."}</p>
          {s.plan.warnings.length ? <p className="st-hint">Note: {s.plan.warnings.map(describeDeployCode).join("; ")}.</p> : null}
          <ol className="st-hint">{s.plan.stages.map((st) => <li key={st.id}>{st.title} — {st.detail}</li>)}</ol>
          <Form onSubmit={() => void m.deploy()}>
            <label className="st-field">
              <span className="st-label">Type {s.plan.confirmation} to confirm</span>
              <input className="st-input" value={s.confirmation} onChange={(e) => m.setConfirmation(e.currentTarget.value)} spellCheck={false} />
            </label>
            <div className="st-row">
              <Button tone="primary" type="submit" disabled={!canDeploy(s)}>{s.phase === "deploying" ? "Deploying…" : "Deploy"}</Button>
              <Button disabled={s.phase === "deploying"} onClick={() => void (async () => { if (await idleOrForced()) await m.rollback(forceBusy); })()}>Roll back</Button>
            </div>
          </Form>
        </div>
      ) : null}
      {s.report ? (
        <div className="st-note" role="status">
          <p>{s.report.failedStage
            ? `Deploy failed at ${s.report.failedStage}; ${s.report.rolledBack ? "the previous release was restored." : "nothing was restored (first install)."}`
            : `Hub is live at ${s.report.url}.`}</p>
          {s.report.ownerWindowOpen && s.report.setupUrl ? (
            <>
              <p className="st-hint">Create the owner in this one-time window:</p>
              <p className="st-pre" style={{ userSelect: "text", wordBreak: "break-all" }}>{s.report.setupUrl}</p>
              <div className="st-row">
                <Button onClick={() => void host.copyText(s.report!.setupUrl!)}>Copy setup link</Button>
                <Button tone="primary" onClick={() => void m.lockRegistration()}>I created the owner — close registration</Button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
      <ErrorText text={s.error} />
      <div className="st-note">
        <span className="st-label">Operations</span>
          <Form onSubmit={() => void run("update")}>
            <div className="st-row">
              <input className="st-input" value={version} onChange={(e) => setVersion(e.currentTarget.value)} placeholder="Hub version (x.y.z)" />
              <input className="st-input" value={updateConfirm} onChange={(e) => setUpdateConfirm(e.currentTarget.value)} placeholder={`Type ${config.host} to update`} />
              <Button type="submit" disabled={ops.busy !== null || !version.trim() || updateConfirm !== config.host}>{ops.busy === "update" ? "Updating…" : "Update hub"}</Button>
            </div>
          </Form>
        <label className="st-row">
          <input type="checkbox" checked={forceBusy} onChange={(e) => setForceBusy(e.currentTarget.checked)} />
          <span>Force the restart while chats or Loop runs are in progress</span>
        </label>
        <div className="st-row">
          <Button disabled={ops.busy !== null} onClick={() => void run("backup")}>{ops.busy === "backup" ? "Backing up…" : "Backup now"}</Button>
          <Button disabled={ops.busy !== null} onClick={() => void run("logs")}>{ops.busy === "logs" ? "Reading…" : "Show logs"}</Button>
          <Button disabled={ops.busy !== null} onClick={() => void run("diag")}>{ops.busy === "diag" ? "Checking…" : "Diagnostics"}</Button>
        </div>
          <Form onSubmit={() => void run("uninstall")}>
            <div className="st-row">
              <input className="st-input" value={uninstallConfirm} onChange={(e) => setUninstallConfirm(e.currentTarget.value)} placeholder={`Type ${config.host} to uninstall (data is kept)`} />
              <Button tone="danger" type="submit" disabled={ops.busy !== null || uninstallConfirm !== config.host}>{ops.busy === "uninstall" ? "Removing…" : "Uninstall"}</Button>
            </div>
          </Form>
        {ops.note ?<p className="st-ok" role="status">{ops.note}</p> : null}
        <ErrorText text={ops.error} />
        {ops.diag ? <p className="st-hint" role="status">{ops.diag}</p> : null}
        {ops.logs ? <pre className="st-log" aria-label="Hub logs">{ops.logs}</pre> : null}
      </div>
    </div>
  );
}
