# Flow for Herdr

Explore live terminals as a map. Follow reporting lines, inspect changes and
switch between grouping by machine and by project. The Flow palette command
puts the focused terminal beside the map. The overlay command keeps the
current layout and shows a read-only preview instead.

## Install

Use a Herdr build with the mod APIs imported by mod/main.js, including
gpui-kit, gpui-base and the Herdr runtime. Install rsync and put herdr-app
on PATH. Run `./install.sh` from a trusted checkout. The installer syncs
mods/flow and mods/flow-open and replaces layouts/flow.json under
HERDR_APP_HOME (default $HOME/.config/herdr-app). Back up local edits first.
It runs herdr-app check for both mods. The application and its patches are
not included.

Optional key bindings to merge into keys.json in the same application directory

```json
{
  "global": {"cmd-shift-f": "mod.open:flow-open"},
  "layout:flow": {"cmd-shift-f": "flow.leave"},
  "mod:flow": {"escape": "flow.escape"}
}
```

## Navigate

Drag the background to pan. Use + and - to zoom, f to fit, g to regroup,
and the arrow keys to select a card. Press Enter to focus its terminal,
x for facts, v to cycle through files and l for the legend. Use Back to
return to your previous layout. Selecting a session can resize its terminal
and mark it seen. Dragging a card into a terminal types its address there.

## Data and integrations

Use only with trusted machines and workspaces. Flow runs shell commands on
connected hosts. It can read Git status, project instructions, agent session
logs, process details, terminal output, account metadata, recap data and
Telegram bridge bindings. Details can appear in the UI and local cache.
Debug exports in the application directory may contain private session data.
Review before sharing anything. Session actions can start agents or change
labels through Herdr and hc. Some actions rely on a local herdr-show helper.

The Gate integration reads status from $HOME/.local/bin/gate where installed.
For optional account labels, put a JSON file per machine in flow-accounts
under the application directory. Use mac.json for the local computer and
the machine name plus .json for remote hosts. Each file has a sources array
of objects. Each entry requires a provider (codex or claude), an account
label and the matching configuration folder in home. Use a leading tilde
for paths under the user’s home directory. For example, mac.json could contain

```json
{"sources":[{"provider":"codex","account":"Demo","home":"~/.codex"}]}
```

An ai-accounts profile name takes precedence over a folder mapping.
Missing or invalid entries are ignored. To enable the
account link, put the HTTPS dashboard URL in flow-accounts/dashboard.txt.
Restart the mod after editing these files. Keep local configuration outside
this checkout.
