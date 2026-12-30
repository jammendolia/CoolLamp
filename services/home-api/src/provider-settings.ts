import type { ProviderOAuthOptions } from './provider-oauth.js';

export function providerSettings(env: NodeJS.ProcessEnv): ProviderOAuthOptions | undefined {
  const client = (name: 'GOOGLE' | 'APPLE' | 'FACEBOOK') => {
    const clientId = env[`COOLLAMP_${name}_CLIENT_ID`];
    const clientSecret = env[`COOLLAMP_${name}_CLIENT_SECRET`];
    if (!clientId && !clientSecret) return undefined;
    if (!clientId || !clientSecret) throw Error(`${name} sign-in requires a client ID and client secret.`);
    return { clientId, clientSecret };
  };

  const google = client('GOOGLE');
  const apple = client('APPLE');
  const facebook = client('FACEBOOK');
  const appleNativeAudience = env.COOLLAMP_APPLE_NATIVE_AUDIENCE;
  if (!google && !apple && !facebook && appleNativeAudience === undefined) return undefined;

  const origin = env.COOLLAMP_PROVIDER_ORIGIN;
  if (!origin) throw Error('Set the CoolLamp provider callback origin.');
  const graphVersion = env.COOLLAMP_FACEBOOK_GRAPH_VERSION;
  if (facebook && !graphVersion) throw Error('Pin the Facebook Graph API version.');

  return { origin, ...(google ? { google } : {}), ...(apple ? { apple } : {}),
    ...(appleNativeAudience !== undefined ? { appleNativeAudience } : {}),
    ...(facebook && graphVersion ? { facebook: { ...facebook, graphVersion } } : {}) };
}
