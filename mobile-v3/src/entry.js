async function start() {
  if (__COOLLAMP_STAGING_PROVIDER_TEST_PROFILES__) {
    const { mountStagingProviderTests } = await import('./staging-provider-tests.js');
    if (await mountStagingProviderTests(__COOLLAMP_HOUSEHOLD_SERVICE_URL__)) return;
  }
  await import('./app.js');
}

void start();
