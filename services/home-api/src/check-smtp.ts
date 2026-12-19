import { smtpSettings } from './config.js';
import { smtpMailer } from './smtp.js';

const config = smtpSettings(process.env);
if (!config) throw Error('Configure CoolLamp SMTP before running this check.');
try {
  await smtpMailer(config).verify();
  console.log('SMTP connection, TLS and authentication succeeded. No email was sent.');
} catch {
  console.error('SMTP check failed. Check connectivity, TLS and authentication.');
  process.exitCode = 1;
}
