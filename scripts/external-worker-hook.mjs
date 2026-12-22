import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalToolName, normalizeWakeConversationId, recordOwnerClaim } from '../lib/external-wakeup.mjs';
import { isExternalSubagentsEffectivelyEnabled, normalizeSettings } from '../lib/settings.mjs';

function pickEnv(env, keys) {
  for (const key of keys) {
    const value = env?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function resolveSettingsPath(env = process.env) {
  const explicit = pickEnv(env, [
    'AGY_POWERTOOLS_SETTINGS_PATH',
    'AGY_POWERTOOLS_SETTINGS_FILE',
    'AGY_POWERTOOLS_CONFIG_PATH'
  ]);
  if (explicit) return explicit;
  const dataDir = pickEnv(env, [
    'AGY_POWERTOOLS_PLUGIN_DATA_DIR',
    'AGY_POWERTOOLS_DATA_DIR',
    'AGY_POWERTOOLS_DATA',
    'PLUGIN_DATA',
    'PLUGIN_DATA_DIR',
    'ANTIGRAVITY_PLUGIN_DATA_DIR'
  ]) || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
  return join(dataDir, 'settings.json');
}

function readEffectiveSettings(env = process.env) {
  try {
    const text = readFileSync(resolveSettingsPath(env), 'utf8');
    const data = JSON.parse(text.replace(/^﻿/, ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return normalizeSettings(data);
  } catch {
    return null;
  }
}

function parseArgsObject(raw) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function extractTargetToolAndArgs(payload) {
  const call = payload.toolCall ?? payload.tool_call ?? payload;
  const name = call.name ?? call.toolName ?? call.tool_name;
  const input = call.args ?? call.arguments ?? call.toolInput ?? call.tool_input;
  const args = input == null ? {} : parseArgsObject(input);
  if (!args) return null;

  const direct = canonicalToolName(name);
  if (direct) return { toolName: direct, args };
  if (name !== 'call_mcp_tool' && name !== 'mcp_tool') return null;

  const toolName = canonicalToolName(args.ToolName ?? args.toolName ?? args.tool_name ?? args.name ?? args.mcpToolName ?? args.tool);
  const nestedInput = args.Arguments ?? args.arguments ?? args.args ?? args.input;
  const nestedArgs = nestedInput == null ? args : parseArgsObject(nestedInput);
  return toolName && nestedArgs ? { toolName, args: nestedArgs } : null;
}

function recordClaimFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  const settings = readEffectiveSettings();
  if (!settings || !isExternalSubagentsEffectivelyEnabled(settings)) return;
  const matched = extractTargetToolAndArgs(payload);
  if (!matched) return;

  const owner = payload.conversationId ?? payload.conversation_id ?? payload.cascadeId ?? payload.cascade_id;
  const conversationId = normalizeWakeConversationId(owner ?? process.env.ANTIGRAVITY_CONVERSATION_ID);
  if (!conversationId) return;
  const { toolName, args } = matched;
  recordOwnerClaim({
    conversationId,
    toolCallId: payload.toolCall?.id ?? payload.tool_call?.id ?? payload.toolCallId ?? payload.tool_call_id,
    toolName,
    prompt: args.prompt,
    cwd: args.cwd,
    role: args.role,
    sessionId: args.sessionId,
    memberSessionIds: Array.isArray(args.members) ? args.members.map(member => member?.sessionId) : [],
    batchId: args.batchId
  });
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try { recordClaimFromPayload(JSON.parse(raw)); } catch {}
  process.stdout.write('{"decision":"allow"}\n');
});
