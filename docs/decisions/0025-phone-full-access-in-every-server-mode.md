---
title: "0025. The iPhone gets the same functions in every server mode"
status: proposed
date: 2026-12-10
amends: "0024 (an SSH server core serves more than Talk while the desktop is connected to it); 0021 (a hub serves the owner's phone more than read)"
---

# ADR 0025: The iPhone gets the same functions in every server mode

**Status:** Proposed (user decisions 2026-12-10, waiting for acceptance). Nothing below is built yet.
**Builds on:** [ADR 0021](0021-team-hub.md) (team hub), [ADR 0023](0023-local-owner-auto-signin.md) (the SSH redeem
key), [ADR 0024](0024-iphone-talk-over-ssh-server.md) (Talk on the SSH server core over Tailscale).

## Context

The user wants pairing and the phone's functions to work the same way whether the desktop runs its own core
(desktop mode), runs on an SSH server (SSH mode) or uses a team hub (server mode), and wants a Tailscale phone to
work from any Wi-Fi or mobile network. What happens today:

| Mode | The phone can pair with | Explorer (Execute) | Loop |
|---|---|---|---|
| Desktop | the desktop's core, every capability | yes | yes, after a desktop approval click |
| SSH | the server core, Talk only (`read`, `compose`, `chat_clear`) | no: `tool_approvals` is never served there (ADR 0024) | no |
| Hub | the hub, `read` only | no | no |

Loop cannot work outside desktop mode for a second reason: the desktop claims and approves phone-queued Loop
commands (`issues.implement`, tier T2) only from a core it spawned itself
(`run-manager-host.ts` `localSpawnedCore`), and `/bus/claimable` and the approve routes need the per-launch bus host
proof, which an SSH core or a hub never has (found 2026-12-04).

Done already (no ADR needed, 2026-12-10): a paired phone now asks `host.addresses` after authenticating and keeps
the host's current addresses, so a desktop that gains Tailscale after pairing is reachable from anywhere; the
desktop's pairing panel says when the computer has no Tailscale address.

User decisions (2026-12-10):

1. SSH mode: Explorer and Loop through the SSH server core **only while the desktop app is connected to it**.
   With the desktop off, the phone keeps Talk only (the user's earlier answer "offline, change nothing" stands).
2. Hub mode: **the hub's owner** gets the full set from the phone; every other member stays read-only.

## Decision

### 1. SSH mode: extra capabilities only while the desktop is present

1. **One more pairing on the SSH core.** In SSH mode, Settings → Phone and browser offers the normal Live Chat
   pairing as well as Talk, so the phone's desktop connection (Type, Work, History) pairs with the server core. The
   listener stays Tailscale-only (ADR 0024 §3) and the PIN routes keep using the redeem key (ADR 0024 §2).
2. **Desktop presence.** The desktop's Rust host sends a heartbeat to the SSH core every 30 s through its verified
   SSH forward, authenticated with the redeem key (`x-llmide-redeem-key`, never seen by the webview). The core
   counts the desktop as present for 90 s after the last heartbeat and as gone at once on an explicit "leaving"
   call at disconnect or app quit.
3. **Served set follows presence.** The SSH core serves its base set (ADR 0024: `read`, `compose`, `chat_clear`)
   always, and adds `tool_approvals` and `workspace_write` only while the desktop is present. `shell` is never
   served on a server core. A change calls the gateway's existing `capabilitiesChanged()`, so every paired phone
   gets a `host.capabilities` event and loses or regains Execute without pairing again. A turn already running when
   the desktop leaves is cancelled at its next tool-approval prompt (that prompt is refused).
4. **Pairing grants the full set.** A device is granted what is served when it pairs (unchanged rule). Pairing is
   done from the desktop's Settings, so the desktop is present and the grant includes `tool_approvals` and
   `workspace_write`; the served set then limits it while the desktop is away.
5. **Projects are the server's.** Explorer runs on projects that live on the SSH server, as every SSH-mode screen
   already does.

### 2. Loop from the phone, in SSH mode and on a hub

1. **The desktop's runner claims from an SSH core.** In SSH mode, `/bus/claimable`, the claim, progress and approve
   routes accept the redeem key in place of the per-launch host proof, and `run-manager-host.ts` polls when the
   core is an SSH core the app is connected to (not only a spawned one). The Factory runs in the server workspace
   through the existing workspace helper. With the desktop gone, nothing claims, and a queued start waits, as today.
2. **The phone may approve its own Loop start** when its device holds `workspace_write` (granted at pairing, served
   now). Today a Loop started from the phone waits for a desktop click, which defeats using the phone away from the
   desk. A device that may already write files, commit and push is not given more power by approving a run that
   stops at Ready to ship; Ship stays a desktop click. A device without `workspace_write` keeps the desktop
   approval. This applies in desktop mode too.
3. **A hub has no Loop yet.** A hub has no desktop runner and no host proof. Loop on a hub needs a server-side
   runner, which this ADR does not decide; the phone shows Loop as unavailable on a hub.

### 3. Hub: the owner gets the full set

1. **Served on the hub:** the deploy env adds `LLMIDE_HOST_API_COMPOSE=1`, `LLMIDE_HOST_API_TOOL_APPROVALS=1` and
   `LLMIDE_HOST_API_WORKSPACE_WRITE=1` (opt-in at deploy, as `WORKSPACE_WRITE` already is). Never `SHELL`.
2. **Granted to the owner only.** `minimalFor` in the gateway strips `compose`, `tool_approvals`,
   `workspace_write` and `shell` from every member whose team role is not `owner`, at pairing and on every token
   re-auth, so a demoted owner loses them on the next connect, and every frame is still checked against the
   member's current row (`COMMAND_CLASS`, ADR 0021).

## Consequences

- **Positive:** one pairing flow in all three modes; Explorer from anywhere over Tailscale while the desktop is
  connected (SSH) or always for the owner (hub); Loop from the phone without a desk click for a device the owner
  trusted with writes.
- **Negative / risks:**
  - A phone that holds `workspace_write` can now start a code-changing run with no click at the desk (Decision 2.2). It still
    stops at Ready to ship, and the device can be revoked from Settings.
  - The SSH core trusts the redeem key for presence and Loop routes. That key already opens pairing on that core
    (ADR 0024), so its blast radius grows from "pair a phone" to "claim and approve Loop commands". It never leaves
    the Rust host and the verified forward.
  - Presence is a lease: up to 90 s after a crash the phone may still see Execute; a prompt in that window is
    refused rather than left hanging.
  - A hub owner's phone can run tools on the shared server; members cannot.
- **Unchanged:** desktop off in SSH mode = Talk only; `shell` is never served on a server core or hub; Ship is
  always a desktop click; viewers and `max_mode: none` members get the minimum (ADR 0021).

## Open questions (answer before the plan)

1. Decision 2.2 (phone approves its own Loop start with `workspace_write`): accept, or keep the desktop click always?
2. Hub Loop (Decision 2.3): leave unavailable, or plan a server-side runner for the hub owner as a separate ADR?
3. The iPhone's Work tab gates Execute on `compose` today; with this ADR it also needs `tool_approvals`, so an SSH
   core without the desktop hides Execute and Loop instead of showing screens that refuse. Auto Tasks and Changes
   have not been checked on an SSH core or a hub yet; the plan must verify them.
