import type { PoolConfig } from 'pg';
import { z } from 'zod';

const smtp = z.strictObject({
  HOST: z.union([z.hostname(), z.ipv4()]),
  PORT: z
    .string()
    .regex(/^[1-9]\d{0,4}$/)
    .transform(Number)
    .pipe(z.number().max(65535))
    .default(587),
  TLS: z.enum(['implicit', 'starttls']).optional(),
  USER: z
    .string()
    .trim()
    .min(1)
    .regex(/^[^\r\n\0]+$/),
  PASSWORD: z
    .string()
    .regex(/^[^\r\n\0]+$/)
    .refine((p) => p.trim().length > 0),
  FROM: z.email().max(254),
});

export function smtpSettings(env: NodeJS.ProcessEnv) {
  const prefix = 'COOLLAMP_SMTP_';
  const entries = Object.entries(env).filter(([name]) => name.startsWith(prefix));
  if (!entries.length) return undefined;
  const parsed = smtp.safeParse(
    Object.fromEntries(entries.map(([name, value]) => [name.slice(prefix.length), value])),
  );
  // Never include a parser error containing submitted settings in the startup log.
  if (!parsed.success)
    throw Error('Invalid CoolLamp SMTP settings. Check HOST, PORT, TLS, USER, PASSWORD and FROM.');
  const { HOST, PORT, TLS, USER, PASSWORD, FROM } = parsed.data;
  const secure = TLS ? TLS === 'implicit' : PORT === 465;
  if ((PORT === 465 && !secure) || (PORT === 587 && secure)) throw Error('SMTP TLS mode conflicts with port.');
  return { host: HOST, port: PORT, secure, user: USER, password: PASSWORD, from: FROM };
}
export type SmtpSettings = NonNullable<ReturnType<typeof smtpSettings>>;

export function passkeySettings(env: NodeJS.ProcessEnv) {
  const rpID = env.COOLLAMP_PASSKEY_RP_ID;
  const origin = env.COOLLAMP_PASSKEY_ORIGIN;
  if (rpID === undefined && origin === undefined) return undefined;
  if (!rpID || !z.hostname().safeParse(rpID).success || rpID !== rpID.toLowerCase() ||
      !rpID.includes('.') || origin !== 'https://' + rpID)
    throw Error('Configure a matching HTTPS CoolLamp passkey relying party ID and origin.');
  return { rpID, origin };
}

export type PasskeySettings = NonNullable<ReturnType<typeof passkeySettings>>;

export function databaseConfig(raw?: string): PoolConfig {
  const invalid = new Error('Set DATABASE_URL to a PostgreSQL URL with explicit credentials and database.');
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    throw invalid;
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    !url.password ||
    !/^\/[\w-]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw invalid;
  // No driver query options or environment fallback for TLS or connection identity.
  const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
  return {
    host: url.hostname.replace(/[\[\]]/g, ''),
    port: Number(url.port || 5432),
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: local ? false : { rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    idle_in_transaction_session_timeout: 15000,
  };
}

export function settings(env: NodeJS.ProcessEnv) {
  const key = env.COOLLAMP_AUTH_CHALLENGE_SECRET ?? '';
  if (!/^[a-f0-9]{64}$/i.test(key) || new Set(Buffer.from(key, 'hex')).size < 16)
    throw Error('Provide a random 32-byte COOLLAMP_AUTH_CHALLENGE_SECRET encoded as hex.');
  if (env.COOLLAMP_EXPOSE_DEVELOPMENT_CODES !== undefined || env.COOLLAMP_DEVELOPMENT_CODES !== undefined)
    throw Error('Development codes are unsupported.');
  const port = Number(env.PORT ?? 4319);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid PORT.');
  return {
    database: databaseConfig(env.DATABASE_URL),
    port,
    key: Buffer.from(key, 'hex'),
    smtp: smtpSettings(env),
    passkeys: passkeySettings(env),
  };
}
