---
name: external-subagent
description: Delegate local-codebase coding, refactoring, debugging, testing, or code review to a configured external agent profile via the agy-powertools_external MCP server using agent_list and agent_run.
---

# External Subagent Delegation

Delegate local-codebase subtasks or independent reviews to the user's configured external agent profiles (`子智能体 (Powertools)`) via `call_mcp_tool` on server `agy-powertools_external`.

## 1. When to Delegate vs Keep on Parent Agent

- **Delegate to `agy-powertools_external`**:
  - Local codebase exploration, reading, searching, coding, refactoring, debugging, test execution, and independent code reviews.
  - Independent parallel subtasks across separate files or modules (launch one `agent_run` call per task).
- **Keep on the parent agent**:
  - Browser automation, `search_web`, and third-party MCP servers or external SaaS integrations.
  - Quick single-file lookups or small edits that do not benefit from delegating.

## 2. MCP Tools (`agy-powertools_external`)

Call these 2 tools directly with `call_mcp_tool`:

### `agent_list` (no parameters)

Inspects availability, visible profiles, and recent sessions. Returns:
- `enabled`: whether external subagents are enabled in Powertools Settings.
- `allowSwitch`: whether the main conversation may switch between configured profiles.
- `profiles`: configured profile list (`{ id, name, description?, isDefault }`).
  - When `allowSwitch` is `false`, **only the single default profile** is returned.
  - When `allowSwitch` is `true`, all configured profiles are returned.
- `sessions`: compact list of active and recent sessions (`sessionId`, `role`, `status`, `profileName`).

### `agent_run` (up to 5 parameters)

| Parameter | Required | Description |
| :--- | :--- | :--- |
| `prompt` | Start / follow-up | Task instructions or follow-up message. Omit when checking status or reading results. |
| `cwd` | Start | Absolute project directory path. Optional on follow-up or status lookup. |
| `profile` | Optional | Profile ID or name. Effective only when `allowSwitch` is `true`; otherwise ignored in favor of the default profile. |
| `role` | Optional | Short task label shown in the Powertools panel. |
| `sessionId` | Optional | Existing session ID. Pass with `prompt` to continue that session, or alone to check status and fetch full output. |

Common patterns:
- **Start a task**: call `agent_run({ prompt, cwd, profile?, role? })`. It starts asynchronously in the background immediately and returns `{ ok: true, status: "running", sessionId, profile }`.
- **Automatic completion notification**: when the background task finishes, the plugin pushes a `<SYSTEM_MESSAGE>` containing the status, duration, and concise output. End your turn instead of polling in a loop. If the output is truncated, call `agent_run({ sessionId })` to fetch the complete result.
- **No-push fallback**: if the launch response includes a `note` field stating that automatic notification is unavailable, call `agent_run({ sessionId })` later to check status and retrieve the result.
- **Follow up / resume**: call `agent_run({ sessionId, prompt })` (`cwd` optional). It automatically reuses the original profile and underlying session.
- **Check status or full result**: call `agent_run({ sessionId })` (omit `prompt`).

## 3. Profile Locking and Setup

- **Profiles are locked**: each profile encapsulates its target agent, model, reasoning effort, permission mode, and service tier. You cannot override those settings per call.
- **Profile switching**: when `allowSwitch` is `false`, omit `profile` and use the default profile. When `allowSwitch` is `true`, pick a valid ID or name from `agent_list` (unknown values return `profile-not-found`).
- **Missing configuration or disabled state**:
  - If `profiles` is empty or `agent_run` returns `no-profile-configured`, stop and ask the user to open Powertools Settings and add a profile under 「子智能体 (Powertools)」.
  - If `enabled` is `false` or `agent_run` returns `disabled`, tell the user to enable external subagents in Powertools Settings.
