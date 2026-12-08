import test from 'node:test';
import assert from 'node:assert/strict';
import { parallelDesignWindow } from '../src/services/o2c/parallelDesign.js';
test('parallel design defaults to off and expires automatically at the configured instant', () => {
  const until='2027-02-05T00:00:00+05:30', t=Date.parse(until);
  assert.equal(parallelDesignWindow(undefined,t).parallelDesignActive,false);
  assert.equal(parallelDesignWindow('2027-02-05',t-1).parallelDesignActive,false);
  assert.equal(parallelDesignWindow(until,t-1).parallelDesignActive,true);
  assert.equal(parallelDesignWindow(until,t).parallelDesignActive,false);
});
