# Updates

Ouroboros checks for a newer version about 10 seconds after it starts and then every 6 hours. The executable asks GitHub for the latest release of `get-ouroboros/ouroboros`; a source checkout compares itself with its upstream branch using `git ls-remote` (it never fetches). To turn the automatic checks off, untick "Check for updates automatically" in the page's Settings (saved in `~/.ouroboros/settings.json`, for every launch), or set `OUROBOROS_NO_UPDATE_CHECK` to anything but `0`, which wins over the setting; "Check now" in the page still works. When a check finds an update, the terminal prints one line about it and the page's sidebar shows an "Update available" button.

The page's Settings dialog has an Updates section with the running version, the status of the last check, a link to the release notes and a "Check now" button. For the release executable it also has "Update and restart", which asks for confirmation and then shows the download progress. Installing:

1. downloads the release build for your platform and checks its size and SHA-256 against the release's digest;
2. unpacks it next to the running executable and runs it with `--version` to make sure it works;
3. replaces the executable and stops the agents;
4. starts the new version, resuming the workspace on the same URL (host, port and token), so open pages reconnect by themselves. The old process stays alive as a small wrapper until the new one exits.

The page can only install when the release has a build for your platform and digest, and the directory of the executable is writable; otherwise it shows where to download the new version. A failed install leaves the current executable untouched and shows the reason.

A source checkout cannot update itself from the page. It reports that its upstream branch has new commits; update it with `git pull && bun install && bun run build`, then restart ouroboros.
