#!/bin/sh
# Manual rollback of a planned-restart upgrade (#594): restores the newest complete backup (or the
# manifest given) exactly as the automatic rollback does: stop the unit, repoint the live link to
# the recorded old runtime, restore the backed-up userdata, start, and require the old version
# healthy. Settings come from the planned-restart env file (the live run needs
# T3_RESTART_UPGRADE_LIVE=1 there). Exit 0 restored and healthy, 2 no manifest or refused,
# 9 restore failed or not healthy (the backup is left untouched).
#   sh scripts/t3-rollback.sh [/path/to/upgrade-backups/<stamp>/manifest.json]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
env_file=${T3_RESTART_ENV_FILE:-$HOME/.config/t3shepherd/planned-t3-restart.env}
if [ -f "$env_file" ]; then set -a; . "$env_file"; set +a; fi
exec node "$here/planned-t3-restart.mjs" --rollback "$@"
