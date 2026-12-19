import { Entry } from '@napi-rs/keyring';
import { smtpSettings } from './config.js';
import { smtpMailer } from './smtp.js';

const sender = 'accounts@coollamp.us';
const [mode, recipient, ...extra] = process.argv.slice(2);
if (
  !['start', 'check', 'send-test'].includes(mode ?? '') ||
  extra.length ||
  (mode === 'send-test' ? !recipient : recipient !== undefined)
) {
  throw Error('Use start, check, or send-test with one recipient.');
}
if (Object.keys(process.env).some((k) => k.startsWith('COOLLAMP_SMTP_')))
  throw Error('Choose either SMTP environment settings or the Resend credential store.');
const password = new Entry('CoolLamp.HomeAPI.Resend', sender).getPassword();
if (!password) throw Error('CoolLamp Resend credential not found for this user.');
const env = {
  COOLLAMP_SMTP_HOST: 'smtp.resend.com',
  COOLLAMP_SMTP_PORT: '465',
  COOLLAMP_SMTP_USER: 'resend',
  COOLLAMP_SMTP_FROM: sender,
  COOLLAMP_SMTP_PASSWORD: password,
};
if (mode === 'start') {
  // Set only this process's configuration before the standard Home API bootstrap.
  Object.assign(process.env, env);
  await import('./main.js');
} else {
  const mail = smtpMailer(smtpSettings(env)!);
  try {
    await mail.verify();
    console.log('Resend SMTP authenticated over TLS.');
  } catch {
    console.error('SMTP verification failed. No message sent.');
    process.exitCode = 1;
  }
  if (!process.exitCode && mode === 'send-test' && recipient) {
    try {
      await mail.sendTest(recipient);
      console.log('Resend accepted one CoolLamp test message.');
    } catch (err) {
      const status = (err as { responseCode?: number })?.responseCode;
      console.error(
        Number.isInteger(status) ? 'SMTP status ' + status : 'Unconfirmed send. Check delivery before retrying.',
      );
      process.exitCode = 1;
    }
  }
}
