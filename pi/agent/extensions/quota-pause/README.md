# Quota pause

Pi pauses before the next model request if an applicable Claude Code quota window reports 97% used or more. It waits until 10 minutes after the last blocking window resets, then checks again. Completed tools and in-flight requests are left alone. The pause works for the main session and Herdr children that load this extension. Sessions using the same Claude Code login share recent readings.

Run `/quota-pause` to see what the selected provider reports. Press Escape to abort a waiting turn. Use `/quota-pause off` to bypass the hold for this session and `/quota-pause on` to enable it again. Leave Pi open for automatic continuation. Set `PI_QUOTA_PAUSE=0` before starting Pi to disable the extension.

The percentage check currently supports models selected directly under `pi-claude-cli` with a local Claude Code OAuth login. It doesn't look through virtual model routers. It uses the Claude Code quota report and rate-limit diagnostics. The usage endpoint is undocumented and may change. The local cache under the Pi agent directory contains quota readings, not credentials. Unknown or unavailable usage does not block a request unless a previous reading has already confirmed a pause that has not yet expired.

For other providers, including Pi's `openai` ChatGPT login, the extension can retry a quota error once if Pi receives an explicit reset timestamp. It waits for that reset plus 10 minutes and retries in the same conversation without replaying tools. If there is no reliable reset, Pi reports the original error. This does not affect provider-internal retries or calls made outside Pi's agent loop.
