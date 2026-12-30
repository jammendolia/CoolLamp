import { createHash } from 'node:crypto';
import { createTransport } from 'nodemailer';
import type { SmtpSettings } from './config.js';
import type { Mailer } from './mail.js';
import { email } from './model.js';

type Message = Parameters<Mailer['send']>[0];

function content({ purpose, code, expiresAt }: Message) {
  if (!/^\d{8}$/.test(code)) throw Error('Invalid verification code.');
  const { subject, action } = {
    enrollment: { subject: 'Approve a new CoolLamp phone', action: 'approve this phone for your Homes' },
    registration: { subject: 'Verify your CoolLamp email', action: 'finish creating your account' },
    'email-verification': { subject: 'Verify your CoolLamp email', action: 'verify your email address' },
    reset: { subject: 'Reset your CoolLamp password', action: 'choose a new password' },
  }[purpose];
  const instruction = 'Enter this code in the CoolLamp app to ' + action + '.';
  const expiry = 'This code expires at ' + expiresAt.toUTCString() + '.';
  const safety = 'Keep this code private. If you did not request it, you can ignore this email.';
  return {
    subject,
    text: [subject, instruction, code, expiry, safety].join('\n\n'),
    html: `<!doctype html><html lang="en"><body style="margin:0;background:#faf7f1;color:#24201c">
      <div style="max-width:480px;margin:auto;padding:32px 24px;font:17px/1.5 sans-serif">
      <strong style="color:#945007">CoolLamp</strong>
      <h1 style="font-size:24px">${subject}</h1><p>${instruction}</p>
      <p style="font: bold 30px monospace;letter-spacing:3px;background:#ffebbc;padding:16px;text-align:center">${code}</p>
      <p>${expiry}</p><p style="font-size:15px">${safety}</p></div></body></html>`,
  };
}

export function smtpMailer(
  config: SmtpSettings,
): Mailer & { verify(): Promise<void>; sendTest(to: string): Promise<void> } {
  const transport = createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: !config.secure,
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    auth: { user: config.user, pass: config.password },
    forceAuth: true,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 6000,
    greetingTimeout: 4000,
    dnsTimeout: 3000,
    socketTimeout: 6000,
  });
  return {
    async verify() {
      await transport.verify();
    },
    async sendTest(to) {
      const result = await transport.sendMail({
        from: { name: 'CoolLamp', address: config.from },
        to: { name: '', address: email.parse(to) },
        subject: 'CoolLamp email delivery test',
        text:
          'This is a test from the CoolLamp Home API. Receiving it confirms that CoolLamp can send email from ' +
          config.from +
          ' to this inbox through Resend. No action is needed.',
        signal: AbortSignal.timeout(15000),
      });
      if (result.accepted.length !== 1 || result.rejected.length) throw Error('SMTP recipient rejected.');
    },
    async send(message) {
      const recipient = email.parse(message.email);
      const remaining = message.expiresAt.getTime() - Date.now();
      if (remaining <= 0) throw Error('Expired verification.');
      // Reuse the message ID on retry without disclosing the API challenge ID.
      const reference = createHash('sha256')
        .update('auth-mail:' + message.challengeId)
        .digest('hex');
      const response = await transport.sendMail({
        from: { name: 'CoolLamp', address: config.from },
        to: { name: '', address: recipient },
        messageId: '<' + reference + '@' + config.from.split('@')[1] + '>',
        headers: { 'Auto-Submitted': 'auto-generated' },
        ...content(message),
        signal: AbortSignal.timeout(Math.min(10000, remaining)),
      });
      if (response.accepted.length !== 1 || response.rejected.length) throw Error('SMTP recipient rejected.');
    },
  };
}
