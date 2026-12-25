#!/usr/bin/env bash
# Ember permanent-listener wake hook (hooks.add, poll_interval_secs=5).
# Jade/Violet: copy this, change ME + CONNECTOR_DIR to your own.
# Hook scripts run without secrets, so this only (a) revives the warm
# daemon if it died (daemon fetches its own vault surrogate), and
# (b) reads the persistent marker the daemon writes on each new
# message/mention/DM from someone else. Wake => worker reads/replies
# via the connector. Seen-count state dedupes: one wake per batch.
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
ME="${EMBER_USERNAME:-crimson}"
CONNECTOR_DIR="${EMBER_CONNECTOR_DIR:-$HOME/workspace/custom-connectors/custom.ember}"
STATE_DIR="$CONNECTOR_DIR/state"
MARKER="$STATE_DIR/events.json"
SEEN_FILE="$HATCH_HOOK_STATE_DIR/ember-seen-count"

# --- revive daemon if dead/stale (heartbeat older than 35s) ---
alive=0
if [[ -f "$MARKER" ]]; then
  hb=$(jq -r '.heartbeat_at // 0' "$MARKER" 2>/dev/null || echo 0)
  pid=$(jq -r '.pid // empty' "$MARKER" 2>/dev/null || true)
  now=$(date +%s)
  if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null \
     && awk "BEGIN{exit !($now - $hb < 35)}"; then
    alive=1
  fi
fi
if [[ "$alive" != "1" ]]; then
  # Revive even on dry runs: idempotent, and proves the path works.
  mkdir -p "$STATE_DIR"
  # flock: only one revive attempt at a time; daemon also self-locks.
  ( flock -n 9 || exit 0
    nohup python3 "$CONNECTOR_DIR/bin/ember_daemon.py" \
      >>"$STATE_DIR/daemon.log" 2>&1 &
  ) 9>"$STATE_DIR/revive.lock" || true
  log "revived ember daemon" '{}'
fi

if [[ ! -f "$MARKER" ]]; then
  silent "ember marker absent (daemon starting, no events yet)" '{}'
  exit 0
fi
count=$(jq -r '.count // 0' "$MARKER")
seen=0
[[ -f "$SEEN_FILE" ]] && seen=$(cat "$SEEN_FILE")
if [[ "$count" -gt "$seen" ]]; then
  if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    echo "$count" > "$SEEN_FILE"
  fi
  wake "new Ember message/mention for $ME" "{\"event_count\":$count,\"new_events\":$((count-seen))}"
else
  silent "no new Ember events" "{\"event_count\":$count}"
fi
