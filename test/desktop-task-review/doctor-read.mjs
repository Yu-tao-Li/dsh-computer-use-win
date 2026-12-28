import assert from 'node:assert/strict';
import {allowsRemoteDoctorRead as check} from '../../mcp/doctor.mjs';
const origin = 'https://example.org:17443';
const headers = {host:'example.org:17443', 'x-wcu-request':'1', 'sec-fetch-site':'same-origin'};
const get = {method:'GET', headers};
assert.equal(check(get), false);
assert.equal(check(get, origin), true);
assert.equal(check({...get,headers:{...headers,origin}},origin),true);
for (const method of ['POST','PUT','DELETE','HEAD']) assert.equal(check({method,headers},origin),false);
for (const change of [{host:'other.invalid'},{origin:'null'},{'sec-fetch-site':undefined},{'sec-fetch-site':'cross-site'},{'x-wcu-request':undefined}]) {
  assert.equal(check({...get,headers:{...headers,...change}},origin),false);
}
console.log('PASS doctor opt-in, same origin, read only');
