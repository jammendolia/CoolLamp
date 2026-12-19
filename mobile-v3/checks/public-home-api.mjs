// Explicit smoke check for the deployed API. No account, email or credentials needed.
import assert from 'node:assert/strict';
import { homeApiEndpoint } from '../src/home-api-endpoint.js';
import { HouseholdServiceClient } from '../src/household-service.js';

const baseUrl = homeApiEndpoint(true);
for (const origin of ['capacitor://localhost', 'https://localhost']) {
  const nativeFetch = async (url, options = {}) => {
    const response = await fetch(url, {
      ...options, headers: { ...options.headers, Origin: origin }, redirect: 'error', signal: AbortSignal.timeout(12000)
    });
    assert.equal(response.headers.get('access-control-allow-origin'), origin, 'Unexpected origin or gateway error');
    assert.match(response.headers.get('cache-control') || '', /no-store/);
    assert.match(response.headers.get('strict-transport-security') || '', /max-age=[1-9]/);
    return response;
  };
  const api = new HouseholdServiceClient({ baseUrl, fetch: nativeFetch });
  const health = await api.request('/health');
  assert.equal(health.status, 'ok');
  const preflight = await nativeFetch(baseUrl + '/v1/session', {
    method: 'OPTIONS',
    headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,content-type' }
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers') || '', /authorization/i);
  assert.match(preflight.headers.get('access-control-allow-headers') || '', /content-type/i);
  await assert.rejects(api.request('/v1/session'), { status: 401, code: 'session-invalid' });
  await assert.rejects(api.request('/v1/auth/login/password', { method: 'POST', body: {} }),
    { status: 400, code: 'invalid-request' });
  console.log(origin, 'health, preflight, session denial and login validation passed');
}
const denied = await fetch(baseUrl + '/health', {
  headers: { Origin: 'https://example.org' }, redirect: 'error', signal: AbortSignal.timeout(12000)
});
assert.equal(denied.status, 403);
assert.notEqual(denied.headers.get('access-control-allow-origin'), '*');
console.log('Unrecognized web origin rejected.');
