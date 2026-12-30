import {test} from "node:test";
import assert from "node:assert/strict";
import {qualify, scenarios} from "./check-storage-performance-parity.mjs";
function fixture() {
  const run = {commit:"a".repeat(40),hardware:"h",dataset:"d",workload:"w",durability:"durable",retention:"same",platform:"p",correctnessPassed:true,recoveryPassed:true,results:Object.fromEntries(scenarios.map(s=>[s,{p50:1,p95:2,p99:3}]))};
  return {upstream:{...structuredClone(run),labsOldToolCallDeletion:true,labsVerified:true},previous:structuredClone(run),candidate:structuredClone(run)};
}
test("equal measurements pass",()=>assert.deepEqual(qualify(fixture()),[]));
test("tail regression fails",()=>{const r=fixture();r.candidate.results.send.p99=4;assert.equal(qualify(r).length,1)});
test("missing measurements fail closed",()=>{const r=fixture();delete r.candidate.results.search;assert.throws(()=>qualify(r))});
test("disabled Labs fails closed",()=>{const r=fixture();r.upstream.labsOldToolCallDeletion=false;assert.throws(()=>qualify(r))});
test("mismatched retention fails closed",()=>{const r=fixture();r.candidate.retention="different";assert.throws(()=>qualify(r))});
