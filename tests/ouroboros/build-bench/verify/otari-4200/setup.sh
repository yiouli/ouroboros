set -eu
[ -d /work/verify-repo ] || exit 1
T=/work/otari-tools; mkdir -p $T
# The project refuses any uv outside 0.13.
[ -x $T/bin/uv ] || UV_TOOL_BIN_DIR=$T/bin UV_TOOL_DIR=$T/uv uv tool install -q 'uv>=0.13.7,<0.14'
export UV_PROJECT_ENVIRONMENT=$T/venv
$T/bin/uv sync -q --dev --frozen --python 3.14
[ -x $T/codex/node_modules/.bin/codex ] || npm install -s --prefix $T/codex @openai/codex@0.177.4
command -v pg_lsclusters > /dev/null || { apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -qq -y postgresql > /dev/null; }
pg_lsclusters -h | grep -q online || pg_ctlcluster "$(pg_lsclusters -h | awk 'NR==1{print $1}')" main start
su postgres -c "psql -qtc \"select 1 from pg_roles where rolname='otari'\"" | grep -q 1 || su postgres -c "psql -qc \"create role otari superuser login password 'otari'\""
su postgres -c "psql -qAt -c 'alter system set fsync = off' -c 'select pg_reload_conf()'" > /dev/null
