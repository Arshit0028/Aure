import test from "node:test";
import assert from "node:assert/strict";

import { canTransition, TRANSITIONS } from "../../src/services/complaints.js";
import { releaseBlocksDecision } from "../../src/services/storeIssueService.js";
import {
  COMPLAINT_STATUS,
  COMPLAINT_CATEGORIES,
  COMPLAINT_RESOLUTIONS,
} from "../../src/models/complaints.js";

/* ---------------------------------------------------------------------------
 * The complaint lifecycle
 * ------------------------------------------------------------------------ */

test("a complaint moves forward the way the desk works", () => {
  assert.equal(canTransition("OPEN", "ACKNOWLEDGED"), true);
  assert.equal(canTransition("ACKNOWLEDGED", "INVESTIGATING"), true);
  assert.equal(canTransition("INVESTIGATING", "RESOLVED"), true);
  assert.equal(canTransition("RESOLVED", "CLOSED"), true);
});

test("a complaint cannot skip from open straight to closed", () => {
  /* Closing without a resolution is how a complaints list becomes a list of
     closed complaints nobody did anything about. */
  assert.equal(canTransition("OPEN", "CLOSED"), false);
  assert.equal(canTransition("ACKNOWLEDGED", "CLOSED"), false);
  assert.equal(canTransition("INVESTIGATING", "CLOSED"), false);
});

test("a resolved or closed complaint can be reopened, because customers come back", () => {
  assert.equal(canTransition("RESOLVED", "INVESTIGATING"), true);
  assert.equal(canTransition("CLOSED", "INVESTIGATING"), true);
  assert.equal(canTransition("REJECTED", "INVESTIGATING"), true);
});

test("reopening is the only way back — nothing silently returns to open", () => {
  for (const from of COMPLAINT_STATUS) {
    assert.equal(canTransition(from, "OPEN"), false, `${from} must not go back to OPEN`);
  }
});

test("a cancelled complaint is the end of the road", () => {
  assert.deepEqual(TRANSITIONS.CANCELLED, []);
});

test("every status the model allows is in the transition table", () => {
  for (const s of COMPLAINT_STATUS) {
    assert.ok(Object.prototype.hasOwnProperty.call(TRANSITIONS, s), `${s} has no row`);
  }
  for (const [from, tos] of Object.entries(TRANSITIONS)) {
    assert.ok(COMPLAINT_STATUS.includes(from), `${from} is not a real status`);
    for (const to of tos) {
      assert.ok(COMPLAINT_STATUS.includes(to), `${from} -> ${to} is not a real status`);
    }
  }
});

test("an unknown status transitions nowhere rather than throwing", () => {
  assert.equal(canTransition("MADE_UP", "CLOSED"), false);
  assert.equal(canTransition(undefined, "CLOSED"), false);
});

test("the categories cover complaints that are not about the product at all", () => {
  /* The reason this is its own document and not an NCR: plenty of complaints
     are paperwork and delivery, and a quality form would mislabel them. */
  for (const c of ["DELIVERY", "DOCUMENTATION", "BILLING", "PACKAGING"]) {
    assert.ok(COMPLAINT_CATEGORIES.includes(c), `${c} missing`);
  }
});

test("a resolution can record that nothing was wrong", () => {
  assert.ok(COMPLAINT_RESOLUTIONS.includes("NO_FAULT_FOUND"));
  assert.ok(COMPLAINT_RESOLUTIONS.includes("WITHDRAWN_BY_CUSTOMER"));
});

/* ---------------------------------------------------------------------------
 * Gate pass: the store releases before anyone approves
 * ------------------------------------------------------------------------ */

const released = { release: { status: "RELEASED" } };
const notReleased = { release: { status: "NOT_RELEASED" } };

test("a gate pass cannot be approved before the store has released it", () => {
  assert.equal(releaseBlocksDecision(notReleased, "APPROVE"), true);
  assert.equal(releaseBlocksDecision(released, "APPROVE"), false);
});

test("a pass with no release recorded at all is not approvable either", () => {
  /* Passes raised before this existed have no release sub-document. Treating a
     missing release as "released" would wave through exactly the documents
     that never went past a storeman. */
  assert.equal(releaseBlocksDecision({}, "APPROVE"), true);
  assert.equal(releaseBlocksDecision({ release: {} }, "APPROVE"), true);
});

test("saying no never waits on the store", () => {
  /* Refusing a request before anyone picks material is the whole point of
     refusing it early. */
  for (const action of ["REJECT", "REQUEST_CHANGES", "CANCEL"]) {
    assert.equal(releaseBlocksDecision(notReleased, action), false, action);
  }
});

test("the check is not fooled by lower case", () => {
  assert.equal(releaseBlocksDecision(notReleased, "approve"), true);
});
