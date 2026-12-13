# Read-only. Every process that carries a Herdr terminal's id in its
# environment (HC_TERMINAL_ID), one P line each: the terminal, pid, parent
# pid, how long it has run (ps etime) and its command line (cut short).
# Only this user's own processes can be seen. Nothing is changed.
if [ -d /proc/self ] && [ -r /proc/self/environ ]; then
  ids=$(grep -a -o -s -H 'HC_TERMINAL_ID=[A-Za-z0-9]*' /proc/[0-9]*/environ 2>/dev/null | sed 's|^/proc/\([0-9]*\)/environ:HC_TERMINAL_ID=|\1 |')
else
  ids=$(ps -axEww -o pid=,command= 2>/dev/null | awk '{ if (match($0, /HC_TERMINAL_ID=[A-Za-z0-9]+/)) print $1, substr($0, RSTART + 15, RLENGTH - 15) }')
fi
[ -z "$ids" ] && exit 0
{ printf '%s\n' "$ids"; echo "--"; ps -axww -o pid=,ppid=,etime=,command= 2>/dev/null; } | awk -v me="$$" '
  !second && $0 == "--" { second = 1; next }
  !second { id[$1] = $2; next }
  ($1 in id) && $1 != me && $2 != me {
    pid = $1; ppid = $2; et = $3
    $1 = ""; $2 = ""; $3 = ""; sub(/^ +/, "")
    printf "P\t%s\t%s\t%s\t%s\t%s\n", id[pid], pid, ppid, et, substr($0, 1, 700)
  }'
