# Read-only. For each folder given: its git checkout, the repo that checkout
# belongs to and its branch (a D line), then every instruction file an agent
# there would read (F lines: scope, path, and the real file behind any link).
# An argument "U:<dir>" is a user-level config folder instead.
rp() { realpath "$1" 2>/dev/null || readlink -f "$1" 2>/dev/null || printf '%s' "$1"; }
emit() { [ -f "$3" ] && printf 'F\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$(rp "$3")"; }
for d in "$@"; do
  case "$d" in
    U:*)
      u="${d#U:}"
      case "$u" in "~/"*) u="$HOME/${u#??}" ;; esac
      emit "$d" user "$u/CLAUDE.md"; emit "$d" user "$u/AGENTS.md"
      continue ;;
    X:*)
      # A file named in a task: "X:<folder>|<path>", the path from that folder.
      rest="${d#X:}"; cwd="${rest%%|*}"; p="${rest#*|}"
      case "$p" in "~/"*) p="$HOME/${p#??}" ;; /*) ;; *) p="$cwd/$p" ;; esac
      emit "$d" task "$p"
      continue ;;
    S:*)
      # An agent's session: "S:<claude|codex>|<id>". Its transcript is looked
      # for under the default config folder and each ai-accounts profile:
      # where it is says which account the agent spends (an A line, with when
      # the transcript last changed). From it, read-only: files named in file
      # tools (T: tool, count, path, real file; Claude only) and messages
      # other terminals sent it or it sent with hc send (M: in|out, the other
      # terminal as written there, when; one line each, the last 400).
      rest="${d#S:}"; kind="${rest%%|*}"; sid="${rest#*|}"
      printf 'S\t%s\n' "$sid"
      # The same id can be under more than one folder (a resumed or copied
      # session): the copy written last is the live one, and its folder says
      # the account.
      f=""
      if [ "$kind" = claude ]; then
        f=$(ls -t "$HOME"/.claude/projects/*/"$sid".jsonl "$HOME"/.config/ai-accounts/accounts/*/claude/projects/*/"$sid".jsonl 2>/dev/null | head -1)
        dir=${f%/projects/*}
      else
        l=$(find "$HOME/.codex/sessions" "$HOME"/.config/ai-accounts/accounts/*/codex/sessions -name "*$sid.jsonl" 2>/dev/null)
        [ -n "$l" ] && f=$(ls -t $l | head -1)
        dir=${f%/sessions/*}
      fi
      [ -z "$f" ] && continue
      printf 'A\t%s\t%s\t%s\n' "$sid" "$dir" "$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null)"
      [ "$kind" = claude ] && grep -o '"name":"[A-Za-z]*","input":{"[a-z_]*path":"[^"]*"' "$f" |
        sed 's/"name":"\([A-Za-z]*\)","input":{"[a-z_]*":"\(.*\)"$/\1 \2/' | sort | uniq -c | sort -rn | head -90 |
        while read -r c tool p; do [ -f "$p" ] && printf 'T\t%s\t%s\t%s\t%s\t%s\n' "$sid" "$tool" "$c" "$p" "$(rp "$p")"; done
      grep -E '"(content|text)":"<hc from=\\"' "$f" | grep -E '"type":"(user|response_item)"' | tail -400 | awk -v sid="$sid" '
        { if (match($0, /<hc from=\\"[^\\" ]*/)) { p = substr($0, RSTART + 11, RLENGTH - 11); t = ""
            if (match($0, /"timestamp":"[^"]*/)) t = substr($0, RSTART + 13, RLENGTH - 13); printf "M\t%s\tin\t%s\t%s\n", sid, p, t } }'
      grep 'hc send ' "$f" | grep -E '"(cmd|command)":"' | grep -E '"type":"(assistant|response_item)"' | grep -v '<hc from=' | tail -400 | awk -v sid="$sid" '
        { if (match($0, /hc send [A-Za-z0-9_\/-]+/)) { p = substr($0, RSTART + 8, RLENGTH - 8); t = ""
            if (match($0, /"timestamp":"[^"]*/)) t = substr($0, RSTART + 13, RLENGTH - 13); printf "M\t%s\tout\t%s\t%s\n", sid, p, t } }'
      continue ;;
    TG)
      # Telegram Control's own record of which topic a Herdr terminal is
      # linked to. Its database is opened read-only (mode=ro) and only the
      # active Herdr links are read: name, terminal, chat, topic, when made.
      for db in "$HOME/.config/telegram-bridge/controller.sqlite3" "$HOME/Library/Application Support/telegram-bridge/controller.sqlite3"; do
        [ -f "$db" ] && command -v python3 >/dev/null 2>&1 && python3 - "$db" <<'PY' 2>/dev/null
import sqlite3, sys
c = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True, timeout=2)
for r in c.execute("select target_id, display_name, chat_id, message_thread_id, created_at from surface_bindings where target_type='herdr' and state='active'"):
    print("K", r[0].split(":")[0], str(r[1]).replace("\t", " ").replace("\n", " "), r[2], r[3], r[4], sep="\t")
PY
      done
      continue ;;
  esac
  top=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null)
  common=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
  br=$(git -C "$d" branch --show-current 2>/dev/null)
  printf 'D\t%s\t%s\t%s\t%s\n' "$d" "$top" "$common" "$br"
  # What isn't committed in that checkout (G lines, at most 60; N: how many).
  if [ -n "$top" ]; then
    st=$(git -C "$top" status --porcelain 2>/dev/null)
    if [ -n "$st" ]; then
      printf 'N\t%s\t%s\n' "$d" "$(printf '%s\n' "$st" | grep -c .)"
      printf '%s\n' "$st" | head -60 | while IFS= read -r l; do printf 'G\t%s\t%s\n' "$d" "$l"; done
    fi
  fi
  at="$top"; [ -z "$at" ] && at="$d"
  for f in CLAUDE.md AGENTS.md BRIEF.md; do emit "$d" repo "$at/$f"; done
  if [ -n "$top" ]; then
    x="$d"; n=0
    while [ "$x" != "$top" ] && [ "$x" != "/" ] && [ "$n" -lt 12 ]; do
      emit "$d" nested "$x/CLAUDE.md"; emit "$d" nested "$x/AGENTS.md"
      x=$(dirname "$x"); n=$((n + 1))
    done
  fi
done
exit 0
