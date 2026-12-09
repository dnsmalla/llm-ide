// The command-bus host proof, held in MEMORY ONLY. The host derives it from its per-launch approval key
// (`host_bus_proof`, desktop/src-tauri/src/host_approval.rs) and returns it solely to the main window and solely while
// the core is the one the host spawned and verified. It is a bearer secret equal in power to the Bypass key for bus
// approvals: this store never persists it, never exposes it to a log or the DOM, and `get()` returns it only while the
// core status says `ready` + `spawned` (an adopted, pending or restarting core never sees it).
//
// SSH mode: the server core was started with this Mac's approval key (ssh_cmds.rs secrets_payload), so the proof gives
// it nothing new. It is still released only while the forward is verified and connected (`sshForwardReady`), and only
// to run one of `SSH_PROOF_TASKS` (the agent meeting). Other tasks behind the same route can file issues or run agents
// (issues.from_notes, issues.implement), so they and every other desktop-class route (issue writes, Loop ship, phone
// pairing, Self-Heal, the command bus) stay closed over SSH.
import { sshForwardReady, type CoreStatus } from "./host";

const PROOF = /^[0-9a-f]{64}$/;

/** The registry tasks an SSH server core may run with the proof: the agent meeting only. */
export const SSH_PROOF_TASKS: ReadonlySet<string> = new Set(["meeting.repo_status"]);

/** True for `POST /kb/tasks/<id>/run` of an allowed task. The id is compared decoded, as the core decodes it. */
export function sshProofAllowed(path: string): boolean {
  const m = /^\/kb\/tasks\/([^/?#]+)\/run(?:[?#]|$)/.exec(path);
  if (!m) return false;
  try {
    return SSH_PROOF_TASKS.has(decodeURIComponent(m[1]!));
  } catch {
    return false;
  }
}

export interface BusProofStore {
  /** The proof for a request to `path` on the current core, or null. */
  get(path: string): string | null;
}

export interface BusProofOptions {
  invoke: (command: string) => Promise<unknown>;
  getStatus: () => CoreStatus | null;
  subscribeStatus: (listener: () => void) => () => void;
  /** False in a plain browser / tests: there is no host to ask. */
  isHost: () => boolean;
}

export function createBusProofStore(o: BusProofOptions): BusProofStore {
  let proof: string | null = null;
  let fetching = false;
  const eligible = (): boolean => {
    const s = o.getStatus();
    return o.isHost() && !!s && ((s.state === "ready" && s.trust === "spawned") || sshForwardReady(s));
  };
  const refresh = (): void => {
    if (!eligible()) {
      proof = null;
      return;
    }
    if (proof !== null || fetching) return;
    fetching = true;
    o.invoke("host_bus_proof")
      .then((v) => {
        proof = typeof v === "string" && PROOF.test(v) && eligible() ? v : null;
      })
      .catch(() => {
        proof = null;
      })
      .finally(() => {
        fetching = false;
      });
  };
  o.subscribeStatus(refresh);
  refresh();
  return {
    get: (path) => {
      if (!eligible()) return null;
      const s = o.getStatus();
      return s && s.mode === "ssh" && !sshProofAllowed(path) ? null : proof;
    },
  };
}
