import { useAuth } from "../../context/AuthContext.jsx";

/**
 * What the store desk may do, in one place.
 *
 * Each of the six store screens used to hand-roll its own permission check, and
 * they had drifted: gate entries asked for
 * `can("inventory.create", "inventory.update", "admin.update")`, MRO issues
 * asked the same, gate passes added `inventory.approve`, and the material queue
 * asked for nothing at all. Six copies of one rule is five chances to get it
 * wrong, and the wrong one is silent — a button that should be hidden simply
 * isn't.
 *
 * ── Mirrors the backend, deliberately ────────────────────────────────────
 *
 * These keys are the same keys `modules/store/routes.js` guards with:
 *
 *   reader   inventory.read | purchase.read | production.read |
 *            maintenance.read | dispatch.read     — the shared read
 *   keeper   inventory.create | inventory.update  — ordinary store writes
 *   poster   inventory.post                       — anything hitting the ledger
 *   approver inventory.approve                    — write-offs and overrides
 *
 * If the two ever disagree the screen is lying: it either hides a button the
 * server would have honoured, or shows one the server refuses. Keeping the
 * vocabulary identical is what makes that easy to check.
 *
 * ── Why `admin.update` is gone ───────────────────────────────────────────
 *
 * Every one of these checks used to accept `admin.update` as an alternative. It
 * bought an administrator nothing — ADMIN holds `*`, which expands to every
 * native key, so they already passed on `inventory.create`. What it bought was
 * a lateral grant: anyone given `admin.update` to maintain users silently
 * gained the ability to post stock movements. Same hole that was in
 * `crudFactory`, same fix.
 *
 * ── This is UX, not enforcement ──────────────────────────────────────────
 *
 * Every check here has a server-side twin and the server is the one that
 * decides. This exists so people are not shown doors that will not open.
 */

/** The shape every store screen reads. */
export function useStoreAccess() {
  const { can } = useAuth();

  /*
   * `post` is separated from ordinary writes on purpose. Creating a draft gate
   * pass and posting a stock movement are different acts with different
   * consequences — one is paperwork, the other moves the ledger, and the ledger
   * cannot be edited afterwards. Letting one permission cover both is how a
   * clerk ends up able to write stock out of the building.
   */
  const read = can(
    "inventory.read",
    "purchase.read",
    "production.read",
    "maintenance.read",
    "dispatch.read",
  );
  const write = can("inventory.create", "inventory.update");
  const post = can("inventory.post");
  const approve = can("inventory.approve");

  return {
    read,
    write,
    post,
    approve,

    /* Named capabilities, so a screen says what it is asking about rather than
       re-deriving it. A reader who sees `access.mayIssueMaterial` knows what is
       being gated; one who sees `can("inventory.post")` has to work it out. */
    mayRaiseGateEntry: write,
    /* The GRN is created by Purchase from the gate entry number; the store records the arrival only. */
    mayReceiveAgainstPo: can("purchase.create", "purchase.update"),
    mayTurnAway: write,
    mayRaiseGatePass: write,
    mayPostGatePass: post,
    mayWriteOffGatePass: approve,
    /* Cancelling a draft / approved pass is paperwork (keeper); cancelling a posted one reverses
       the stock movement — store manager only (inventory.cancel), like the server. */
    mayCancelGatePass: write || can("inventory.cancel"),
    mayCancelPostedGatePass: can("inventory.cancel"),
    mayMoveReturnDate: can("inventory.update"),
    mayRemind: can("inventory.update", "accounts.update"),
    mayEditReminderSettings: can("inventory.approve", "admin.update"),
    mayRaiseMro: write,
    mayIssueMro: post,
    mayApproveMro: can("inventory.approve", "approvals.approve"),
    mayIssueMaterial: post,
    mayReleaseToFg: post,
    mayImportItems: write,
    mayPostOpeningStock: post,
    mayExport: can("inventory.export", "inventory.read"),

    /**
     * Why an action is unavailable, in words.
     *
     * A disabled button teaches nobody anything. "This needs inventory.post —
     * ask an administrator to grant it on the Access screen" sends a
     * storekeeper somewhere; a grey rectangle sends them to whoever answers
     * first.
     */
    reason(capability) {
      const needed = {
        write: "inventory.create or inventory.update",
        post: "inventory.post",
        approve: "inventory.approve",
      }[capability];
      return needed
        ? `This needs ${needed}. An administrator can grant it on the Access screen.`
        : "You do not have permission for this.";
    },
  };
}

export default useStoreAccess;
