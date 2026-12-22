export const HOST_SESSION_ENV_KEYS = Object.freeze([
  'ANTIGRAVITY_CONVERSATION_ID',
  'AGY_CONVERSATION_ID',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_PARENT_CONVERSATION_ID',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_AGENTAPI_CSRF_TOKEN',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_APP_DATA_DIR',
  'ANTIGRAVITY_USER_DATA_DIR',
  'ANTIGRAVITY_GEMINI_DIR'
]);

export function isolatedHostEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of HOST_SESSION_ENV_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIGRAVITY_SIDECAR_')) delete env[key];
  }
  return { ...env, ...extra };
}
