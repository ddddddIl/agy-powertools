(() => {
  const isExternalSubagentsEffectivelyEnabled = settings => Boolean(settings && settings.enabled !== false && settings.externalSubagents === true && Array.isArray(settings.externalProfiles) && settings.externalProfiles.length > 0);
  globalThis.__agyIsExternalSubagentsEffectivelyEnabled = isExternalSubagentsEffectivelyEnabled;
})();
