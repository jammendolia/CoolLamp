export const liveHomeApi = 'https://api.coollamp.us';

// Native builds use the live account service. Browser fixtures stay on loopback.
// Only a build-time setting can override the default.
export function homeApiEndpoint(isNative, override = '') {
  if (!override) return isNative ? liveHomeApi : 'http://127.0.0.1:4317';
  const url = new URL(override);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The Home API URL must be an origin without credentials.');
  }
  if (url.origin === liveHomeApi && isNative) return liveHomeApi;
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && ['http:', 'https:'].includes(url.protocol)) {
    return url.origin;
  }
  throw new Error('Use the CoolLamp HTTPS API in native builds or a loopback test endpoint.');
}
