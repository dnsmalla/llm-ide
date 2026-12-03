// The shapes of a host-minted Loop approval (see approvals-host.ts, which asks the host for them). Core files name
// these types from here, so the Loop core never imports a *-host.ts file.
export interface LoopApproval {
  token: string;
  expiresAtMs: number;
  stageIds: string[];
  faultCount: number;
}

export interface LoopApprovalStatus {
  approved: boolean;
  pending: number;
  expiresAtMs: number | null;
  token: string | null;
}
