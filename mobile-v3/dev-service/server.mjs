import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HouseholdDevelopmentService, ServiceError, newDevelopmentState } from './home-service.mjs';
import { AuthError } from './account-auth.mjs';

const maxBody = 256 * 1024;
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const json = (response, status, value) => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    Vary: 'Origin' });
  response.end(JSON.stringify(value));
};
const token = request => request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : '';

function localBrowserOrigin(value) {
  try {
    const url = new URL(value);
    return url.origin === value && url.protocol === 'http:' && loopbackHosts.has(url.hostname);
  } catch { return false; }
}

async function body(request) {
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBody) throw new ServiceError(413, 'request-too-large', 'Request is too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ServiceError(400, 'invalid-json', 'Request body must be valid JSON.'); }
}

export function createHouseholdServer(service) {
  return createServer(async (request, response) => {
    const origin = request.headers.origin;
    if (origin !== undefined && !localBrowserOrigin(origin)) {
      return json(response, 403, { code: 'development-origin', message: 'Use this development service from a local preview.' });
    }
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (request.method === 'OPTIONS') return json(response, 204, null);
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/health') return json(response, 200, { status: 'ok', service: 'coollamp-household-development' });
      if (request.method === 'POST' && url.pathname === '/v1/auth/register/start') return json(response, 200, await service.beginRegistration(await body(request)));
      if (request.method === 'POST' && url.pathname === '/v1/auth/register/verify') return json(response, 200, await service.verifyRegistration(await body(request)));
      if (request.method === 'POST' && url.pathname === '/v1/auth/login/password') return json(response, 200, await service.passwordLogin(await body(request)));
      if (request.method === 'POST' && url.pathname === '/v1/auth/login/provider') return json(response, 200, await service.providerLogin(await body(request)));
      if (request.method === 'POST' && url.pathname === '/v1/auth/password-reset/start') return json(response, 200, await service.beginPasswordReset(await body(request)));
      if (request.method === 'POST' && url.pathname === '/v1/auth/password-reset/complete') return json(response, 200, await service.completePasswordReset(await body(request)));
      let match;
      if (request.method === 'GET' && url.pathname === '/v1/session') return json(response, 200, service.sessionView(token(request)));
      if (request.method === 'POST' && url.pathname === '/v1/session/logout') return json(response, 200, service.logout(token(request)));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/auth\/providers\/(apple|google|facebook)\/link$/))) return json(response, 200, await service.linkProvider(token(request), { provider: match[1], ...(await body(request)) }));
      if (request.method === 'POST' && url.pathname === '/v1/installations/envelope-key') return json(response, 200, service.registerEnvelopeRecipient(token(request), await body(request)));
      if (request.method === 'POST' && url.pathname === '/v1/homes') return json(response, 200, service.createHome(token(request), await body(request)));
      if (request.method === 'GET' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})$/))) return json(response, 200, service.homeView(token(request), match[1]));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/migrate-existing$/))) return json(response, 200, service.migrateExistingHome(token(request), match[1], await body(request)));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/invitations$/))) return json(response, 200, service.invite(token(request), match[1], await body(request)));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/invitations\/([a-f0-9]{32})\/accept$/))) return json(response, 200, service.acceptInvitation(token(request), match[1]));
      if (request.method === 'GET' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/grant-deliveries$/))) return json(response, 200, service.grantDeliveryWork(token(request), match[1]));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/grant-deliveries\/([a-f0-9]{32})\/envelope$/))) return json(response, 200, service.uploadGrantEnvelope(token(request), match[1], match[2], await body(request)));
      if (request.method === 'GET' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/grant-envelopes$/))) return json(response, 200, service.recipientGrantEnvelopes(token(request), match[1]));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/grant-deliveries\/([a-f0-9]{32})\/confirm$/))) return json(response, 200, service.confirmGrantDelivery(token(request), match[1], match[2], await body(request)));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/commands$/))) return json(response, 200, service.command(token(request), match[1], await body(request)));
      if (request.method === 'GET' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/commands\/([a-f0-9]{32})$/))) return json(response, 200, service.commandReceipt(token(request), match[1], match[2]));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/installations\/([a-f0-9]{32})\/revoke$/))) return json(response, 200, service.revokeInstallation(token(request), match[1], match[2]));
      if (request.method === 'POST' && (match = url.pathname.match(/^\/v1\/homes\/([a-f0-9]{32})\/people\/([a-f0-9]{32})\/revoke$/))) return json(response, 200, service.revokeMembership(token(request), match[1], match[2]));
      return json(response, 404, { code: 'not-found', message: 'Endpoint not found.' });
    } catch (error) {
      const status = error instanceof ServiceError || error instanceof AuthError ? error.status : 500;
      return json(response, status, { code: error.code || 'service-error', message: status === 500 ? 'Development Home service failed.' : error.message });
    }
  });
}

async function loadDatabase(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return newDevelopmentState(); throw error; }
}

async function main() {
  const port = Number(process.env.PORT || 4317), host = process.env.HOST || '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1') throw Error('The development Home service requires a loopback address.');
  const serviceDirectory = dirname(fileURLToPath(import.meta.url));
  const databasePath = resolve(process.env.COOLLAMP_HOME_DATA || resolve(serviceDirectory, '.data/home-service-v1.json'));
  await mkdir(dirname(databasePath), { recursive: true });
  let writes = Promise.resolve();
  const challengeSecret = process.env.COOLLAMP_AUTH_CHALLENGE_SECRET ? Buffer.from(process.env.COOLLAMP_AUTH_CHALLENGE_SECRET, 'utf8') : undefined;
  const service = new HouseholdDevelopmentService({ state: await loadDatabase(databasePath), challengeSecret, exposeDevelopmentCodes: true, onChange: state => {
    writes = writes.then(async () => {
      const temporary = databasePath + '.next';
      await writeFile(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, databasePath);
    }).catch(error => console.error('Could not persist development Home data:', error.message));
  } });
  createHouseholdServer(service).listen(port, host, () => console.log(`CoolLamp household development service listening on http://${host}:${port}`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
