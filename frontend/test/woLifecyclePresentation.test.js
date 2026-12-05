import test from "node:test";
import assert from "node:assert/strict";
import { lifecycleCardState } from "../src/lib/woLifecyclePresentation.js";
const cases=[
  [
    {
      "stage": "ORDER_RECEIVED",
      "from": [
        "MATERIAL_READY"
      ],
      "path": "start",
      "allowed": true,
      "anyIssued": true
    },
    false,
    false
  ],
  [
    {
      "stage": "MATERIAL_READY",
      "from": [
        "MATERIAL_READY"
      ],
      "path": "start",
      "allowed": true,
      "anyIssued": false
    },
    false,
    false
  ],
  [
    {
      "stage": "MATERIAL_READY",
      "from": [
        "MATERIAL_READY"
      ],
      "path": "start",
      "allowed": true,
      "anyIssued": true
    },
    true,
    false
  ],
  [
    {
      "stage": "MATERIAL_READY",
      "from": [
        "MATERIAL_READY"
      ],
      "path": "start",
      "allowed": false,
      "anyIssued": true
    },
    false,
    false
  ],
  [
    {
      "stage": "IN_PRODUCTION",
      "from": [
        "IN_PRODUCTION"
      ],
      "path": "complete",
      "allowed": true,
      "producedQty": 0
    },
    false,
    false
  ],
  [
    {
      "stage": "IN_PRODUCTION",
      "from": [
        "IN_PRODUCTION"
      ],
      "path": "complete",
      "allowed": true,
      "producedQty": 1,
      "checking": true
    },
    false,
    false
  ],
  [
    {
      "stage": "IN_PRODUCTION",
      "from": [
        "IN_PRODUCTION"
      ],
      "path": "complete",
      "allowed": true,
      "producedQty": 1
    },
    true,
    false
  ],
  [
    {
      "stage": "INSPECTION",
      "from": [
        "COMPLETED"
      ],
      "path": "to-inspection",
      "allowed": true
    },
    false,
    true
  ],
  [
    {
      "stage": "INVOICING",
      "from": [
        "INVOICING"
      ],
      "path": "close",
      "allowed": true,
      "canDispatch": false
    },
    false,
    false
  ],
  [
    {
      "stage": "INVOICING",
      "from": [
        "INVOICING"
      ],
      "path": "close",
      "allowed": true,
      "canDispatch": true
    },
    true,
    false
  ],
  [
    {
      "stage": "INVOICING",
      "from": [
        "INVOICING"
      ],
      "path": "close",
      "allowed": true,
      "canDispatch": true,
      "busy": true
    },
    false,
    false
  ],
  [
    {
      "stage": "CLOSED",
      "from": [
        "INVOICING"
      ],
      "path": "close",
      "allowed": true,
      "canDispatch": true
    },
    false,
    true
  ],
  [
    {
      "stage": "INSPECTION",
      "from": [
        "INSPECTION"
      ],
      "path": "qc-approve",
      "allowed": false
    },
    false,
    false
  ]
];
for(const [i,[args,enabled,passed]] of cases.entries()) test("Lifecycle card "+(i+1),()=>{const s=lifecycleCardState(args);assert.equal(s.enabled,enabled);assert.equal(s.passed,passed);});
