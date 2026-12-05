import test from "node:test";
import assert from "node:assert/strict";
import { lifecycleCardState, matchesLifecycleStage } from "../src/lib/woLifecyclePresentation.js";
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


// Regression: use the same mixed stage representation as WorkOrderTail.jsx.
import { readFileSync } from "node:fs";
const componentSource = readFileSync(new URL("../src/components/WorkOrderTail.jsx", import.meta.url), "utf8");
const actualActions = [...componentSource.matchAll(/from:\s*(\[[^\]]*\]|"[^"]*"),\s*path:\s*"([^"]+)"/g)].map(m=>({from:JSON.parse(m[1]),path:m[2]}));
test("actual production lifecycle action definitions are covered",()=>assert.equal(actualActions.length,6));
for(const stage of [undefined,null,"ORDER_RECEIVED",...["MATERIAL_CHECK","MATERIAL_SHORTAGE","MATERIAL_READY","READY_FOR_PRODUCTION","IN_PRODUCTION","COMPLETED","INSPECTION","QC_PASSED","INVOICING","CLOSED"]]) {
  for(const action of actualActions) test("renders actual "+action.path+" action at "+stage,()=>{
    const result=lifecycleCardState({...action,stage,allowed:true,anyIssued:true,producedQty:1,canDispatch:true});
    const expected=(Array.isArray(action.from)?action.from:[action.from]).includes(stage);
    assert.equal(result.live,expected);
    assert.equal(result.enabled,expected);
  });
}
test("invalid stage configurations remain disabled",()=>{
  for(const from of [null,undefined,[],{},42,"UNKNOWN",["UNKNOWN","IN_PRODUCTION"]]) assert.equal(lifecycleCardState({stage:"IN_PRODUCTION",from,path:"complete",allowed:true,producedQty:1}).enabled,false);
});
test("stage match is exact, not a substring",()=>assert.equal(matchesLifecycleStage("PRODUCTION","IN_PRODUCTION"),false));
