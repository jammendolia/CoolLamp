import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, unlink, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { generate } from 'selfsigned';
import { SMTPServer } from 'smtp-server';
import { smtpSettings } from '../src/config.js';
import { schema } from '../src/db.js';
import { device, signPhone } from './phone.js';
import { cluster, freePort } from './postgres.js';

const base = {
  COOLLAMP_SMTP_HOST: '127.0.0.1',
  COOLLAMP_SMTP_USER: 'fixture',
  COOLLAMP_SMTP_PASSWORD: randomBytes(32).toString('hex'),
  COOLLAMP_SMTP_FROM: 'accounts@example.org',
};

test('SMTP settings reject partial credentials, injection and TLS downgrades', () => {
  assert.equal(smtpSettings({}), undefined);
  assert.equal(smtpSettings(base)?.secure, false);
  assert.equal(smtpSettings({ ...base, COOLLAMP_SMTP_PORT: '465' })?.secure, true);
  for (const invalid of [
    { COOLLAMP_SMTP_USER: ' ' },
    { COOLLAMP_SMTP_PASSWORD: '' },
    { COOLLAMP_SMTP_TLS: 'off' },
    { COOLLAMP_SMTP_FROM: 'a@example.org\r\nBcc: other@example.org' },
    { COOLLAMP_SMTP_PORT: '65536' },
    { COOLLAMP_SMTP_REJECT_UNAUTHORIZED: 'false' },
    { COOLLAMP_SMTP_HOST: 'smtp://example.org' },
  ])
    assert.throws(
      () => smtpSettings({ ...base, ...invalid }),
      (e: Error) => !e.message.includes(base.COOLLAMP_SMTP_PASSWORD),
    );
  assert.throws(() => smtpSettings({ COOLLAMP_SMTP_HOST: 'localhost' }));
});

test('compiled entry points with authenticated local SMTP', async (t) => {
  const cert = await generate([{ name: 'commonName', value: 'localhost' }], {
    algorithm: 'sha256',
    keySize: 2048,
    extensions: [
      { name: 'basicConstraints', cA: true },
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
        ],
      },
    ],
  });
  const directory = await mkdtemp(resolve('.pg-test-cert-'));
  const ca = join(directory, 'fixture.crt');
  await writeFile(ca, cert.cert);
  t.after(async () => {
    await unlink(ca);
    await rmdir(directory);
  });
  const messages: string[] = [];
  let authAttempts = 0;
  const local = async (mode: 'implicit' | 'starttls' | 'plain') => {
    const server = new SMTPServer({
      secure: mode === 'implicit',
      key: cert.private,
      cert: cert.cert,
      disabledCommands: mode === 'plain' ? ['STARTTLS'] : [],
      disableReverseLookup: true,
      closeTimeout: 1000,
      logger: false,
      onAuth(auth, session, done) {
        authAttempts++;
        if (
          !session.secure ||
          auth.username !== base.COOLLAMP_SMTP_USER ||
          auth.password !== base.COOLLAMP_SMTP_PASSWORD
        )
          return done(Error('Invalid fixture authentication'));
        done(null, { user: 'fixture' });
      },
      onData(stream, session, done) {
        let raw = '';
        stream.on('data', (chunk) => {
          raw += chunk.toString();
        });
        stream.on('end', () => {
          if (!session.secure || !session.user) return done(Error('TLS and authentication required'));
          messages.push(raw);
          done();
        });
      },
    });
    server.on('error', () => {
      /* negative TLS cases close their socket */
    });
    await new Promise<void>((ok, fail) => {
      server.server.once('error', fail);
      server.listen(0, '127.0.0.1', ok);
    });
    t.after(() => new Promise<void>((ok) => server.close(ok)));
    const address = server.server.address();
    assert.ok(address && typeof address !== 'string');
    return {
      ...base,
      COOLLAMP_SMTP_PORT: String(address.port),
      COOLLAMP_SMTP_TLS: mode === 'implicit' ? 'implicit' : 'starttls',
      NODE_EXTRA_CA_CERTS: ca,
      NODE_ENV: 'production',
    };
  };
  const env = await local('starttls');
  const check = (env: NodeJS.ProcessEnv) =>
    promisify(execFile)(process.execPath, ['dist/src/check-smtp.js'], {
      env,
      windowsHide: true,
      timeout: 12000,
    });

  await t.test(
    'requires TLS, a trusted certificate and a valid login, verifies without sending',
    async () => {
      await assert.rejects(check({ ...env, NODE_EXTRA_CA_CERTS: undefined }));
      await assert.rejects(check(await local('plain')));
      assert.equal(authAttempts, 0);
      await assert.rejects(check({ ...env, COOLLAMP_SMTP_PASSWORD: 'incorrect' }));
      await check(env);
      await check(await local('implicit'));
      assert.equal(messages.length, 0);
    },
  );

  await t.test('codes delivered through SMTP verify a new account and reset its password', async () => {
    const instance = await cluster();
    try {
      await schema(instance.pool, true);
      const port = await freePort();
      const child = spawn(process.execPath, ['dist/src/main.js'], {
        env: {
          ...env,
          DATABASE_URL: instance.url,
          PORT: String(port),
          COOLLAMP_AUTH_CHALLENGE_SECRET: randomBytes(32).toString('hex'),
        },
        windowsHide: true,
        stdio: 'ignore',
      });
      const closed = once(child, 'close');
      try {
        const url = 'http://127.0.0.1:' + port;
        for (let i = 0; i < 60; i++) {
          if ((await fetch(url + '/health').catch(() => undefined))?.ok) break;
          await delay(100);
        }
        const post = async (path: string, data: object, status = 200) => {
          const response = await fetch(url + '/v1/auth/' + path, {
            method: 'POST',
            body: JSON.stringify(data),
            headers: { 'content-type': 'application/json' },
          });
          assert.equal(response.status, status, path);
          return (await response.json()) as {
            challengeId: string;
            sessionToken?: string;
            code?: string;
            developmentCode?: string;
            message?: string;
          };
        };
        const receive = async (index: number, subject: string, challengeId: string) => {
          for (let i = 0; i < 120 && !messages[index]; i++) await delay(50);
          const raw = messages[index];
          assert.ok(raw, 'Expected mail from the queue');
          assert.ok(raw.includes('Subject: ' + subject) && raw.includes('To: user@example.org'));
          assert.ok(raw.includes('From: CoolLamp <accounts@example.org>'));
          assert.ok(raw.includes('text/plain') && raw.includes('text/html'));
          assert.ok(!raw.includes(challengeId) && !raw.includes(base.COOLLAMP_SMTP_PASSWORD));
          const code = /^([0-9]{8})\r?$/m.exec(raw)?.[1];
          assert.ok(code && !raw.split('\r\n\r\n')[0]!.includes(code));
          return code;
        };
        const login = {
          email: 'user@example.org',
          password: 'this is a test password',
          installation: device(),
        };
        async function proof(purpose: string, subject: string) {
          const installation = login.installation;
          const { nonce } = (await post('phone/challenge', {
            purpose,
            subject,
            installation,
          })) as unknown as { nonce: string };
          return { installation, proof: { nonce, ...signPhone(installation, nonce) } };
        }
        const signup = await post('register/start', { ...login, displayName: 'Tester' });
        assert.ok(!signup.code && !signup.developmentCode);
        const code = await receive(0, 'Verify your CoolLamp email', signup.challengeId);
        const account = await post('register/verify', {
          challengeId: signup.challengeId,
          code,
          ...(await proof('registration', signup.challengeId)),
        });
        assert.ok(account.sessionToken);
        const unknown = await post('password-reset/start', { email: 'unknown@example.org' });
        const reset = await post('password-reset/start', { email: login.email });
        assert.equal(reset.message, unknown.message);
        assert.ok(!reset.code && !reset.developmentCode);
        const password = 'a different test password';
        await post('password-reset/complete', {
          challengeId: reset.challengeId,
          password,
          code: await receive(1, 'Reset your CoolLamp password', reset.challengeId),
        });
        await post('login/password', { ...login, ...(await proof('login', login.email)) }, 401);
        assert.ok(
          (await post('login/password', { ...login, password, ...(await proof('login', login.email)) }))
            .sessionToken,
        );
        login.installation = device();
        const next = await post('login/password', {
          ...login,
          password,
          ...(await proof('login', login.email)),
        });
        assert.equal(next.sessionToken, undefined);
        const approvalCode = await receive(2, 'Approve a new CoolLamp phone', next.challengeId);
        const approved = await post('phone/approve', {
          challengeId: next.challengeId,
          code: approvalCode,
          ...(await proof('enrollment', next.challengeId)),
        });
        assert.ok(approved.sessionToken);
        assert.equal(messages.length, 3);
        assert.equal((await instance.pool.query("SELECT * FROM outbox WHERE topic='auth-mail'")).rowCount, 3);
      } finally {
        child.kill();
        await closed;
      }
    } finally {
      await instance.close();
    }
  });
});
