# Environment variables

- `OUROBOROS_ACP_CMD`: the command that starts the ACP server, instead of the bundled `antigravity-acp`; for example `agy acp`.
- `OUROBOROS_HOME`: the base directory for saved sessions and the settings file (global keep-awake options only), instead of `~/.ouroboros`. Embedders get the same `<APP>_HOME` convention from `appHome(appName)`.
- `OUROBOROS_SESSIONS_DIR`: where saved sessions for `--resume` go, instead of `<home>/sessions`.
- `OUROBOROS_SETTINGS_FILE`: the global settings file (keep-awake options only), instead of `<home>/settings.json`.
- `OUROBOROS_FEEDBACK_FILE`: where agents' harness feedback is appended, instead of `<home>/feedback.jsonl`.
- `OUROBOROS_DEBUG`: set to show backend debug output, including the ACP server's stderr.
- `OUROBOROS_NO_UPDATE_CHECK`: set to anything but `0` to turn off the automatic update checks (see [Updates](/guide/updates)).

