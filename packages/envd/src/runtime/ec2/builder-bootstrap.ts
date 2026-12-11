/**
 * What the builder VM runs (design §5.7 The builder VM, §12.2, §14.4): its user-data, `daemon.json`,
 * the firewall build steps can't change, and `builder.sh` with its `idle`, `floor` and `gc` timers.
 * Pure: the scripts are TypeScript constants installed into /opt/pixie/ by user-data.
 */
import { CLOUD_DIR, ecrLogin, heredoc, HOST_SCRIPT, HOST_SH, HOST_USER, PEAK_UNIT, scrubEveryBoot, sshKeys, STATE_DIR } from "./bootstrap.js";

export const BUILDER_SH = "/opt/pixie/builder.sh";
/** git/, files/, builds/<id>/, last-queued and last-contact, on the VM's root disk, which ends with it (GH-983). */
export const BUILDER_ROOT = "/var/lib/pixie-builder";
/** Where envd stages a build's secrets until its unit moves them into its private runtime directory. */
export const STAGE_DIR = "/run/pixie-stage";
/** Settings the launch writes: IDLE_MINUTES. */
export const BUILDER_ENV = "/etc/pixie-builder.env";
/** Available memory below which the newest build is stopped (design §5.7 Memory floor). */
export const FLOOR_MB = 2048;
/** No contact from envd or the executor for this long stops the builder, whatever is running (design §12.2). */
export const CONTACT_MINUTES = 30;
export const IDLE_TIMER = "pixie-builder-idle.timer";

/**
 * `daemon.json`: the containerd image store, the only one with which Docker's own build driver exports BuildKit's
 * cache to a registry (GH-983), BuildKit's cache kept to 300GB and 7 days unused, and no traffic between containers.
 */
export const DAEMON_JSON = JSON.stringify({
  features: { "containerd-snapshotter": true },
  icc: false,
  builder: { gc: { enabled: true, defaultKeepStorage: "300GB", policy: [{ filter: ["unused-for=168h"] }, { keepStorage: "300GB", all: true }] } },
}, null, 2);

/**
 * `builder.sh` on the builder VM:
 *   idle              shuts the VM down, which terminates it, when no pixie-build-* unit is active and nothing was
 *                     queued for IDLE_MINUTES, or when envd hasn't been in contact for CONTACT_MINUTES, whatever runs
 *   floor             stops the newest build unit when available memory is below FLOOR_MB
 *   gc                sweeps images a build left behind for a day (a build removes its own, GH-978), build directories
 *                     after 14 days and services' token directories after 7
 *   firewall          drops the metadata endpoint for containers and every port docker0 reaches but the services'
 *   allow-port PORT   opens one build-time service's published port to builds
 *   set-idle MINUTES  the idle period, which the builder VM's launch sets
 * PIXIE_BUILDER_ROOT, PIXIE_STATE_DIR, PIXIE_BUILDER_ENV, PIXIE_MEMINFO and PIXIE_UPTIME move its files, for tests.
 */
export const BUILDER_SCRIPT = `#!/bin/bash
set -u
ROOT=\${PIXIE_BUILDER_ROOT:-${BUILDER_ROOT}}
STATE=\${PIXIE_STATE_DIR:-${STATE_DIR}}
ENVF=\${PIXIE_BUILDER_ENV:-${BUILDER_ENV}}
MEMINFO=\${PIXIE_MEMINFO:-/proc/meminfo}
IDLE_MINUTES=30
[ -f "$ENVF" ] && . "$ENVF"
now=$(date +%s)
boot=$(( now - $(cut -d. -f1 "\${PIXIE_UPTIME:-/proc/uptime}") ))
# A marker older than this boot counts from the boot: a builder just started isn't idle since it last stopped.
since() { local m; m=$(stat -c %Y "$1" 2>/dev/null || echo 0); [ "$m" -gt "$boot" ] && echo "$m" || echo "$boot"; }
# The VM serves one build, and its launch makes a shutdown from inside terminate it, disk and all (GH-983).
power_off() { shutdown -h now "$1"; }
units() { systemctl list-units --type=service --state=active,activating --no-legend --plain 'pixie-build-*' 2>/dev/null | awk '{print $1}'; }
case "\${1:-}" in
  idle)
    # While it bootstraps, nothing can queue: only the contact limit, counted from boot, applies.
    if [ ! -f "$STATE/bootstrapped" ]; then
      [ $(( now - boot )) -ge $(( ${CONTACT_MINUTES} * 60 )) ] && power_off "pixie: bootstrap never finished"
      exit 0
    fi
    if [ $(( now - $(since "$ROOT/last-contact") )) -ge $(( ${CONTACT_MINUTES} * 60 )) ]; then
      echo "no contact for ${CONTACT_MINUTES} minutes" > "$ROOT/stopped-reason"; power_off "pixie: no contact"; exit 0
    fi
    [ -n "$(units)" ] && exit 0
    if [ $(( now - $(since "$ROOT/last-queued") )) -ge $(( IDLE_MINUTES * 60 )) ]; then
      echo "idle for $IDLE_MINUTES minutes" > "$ROOT/stopped-reason"; power_off "pixie: idle"
    fi
    ;;
  floor)
    avail=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' "$MEMINFO")
    [ "$avail" -ge ${FLOOR_MB} ] && exit 0
    newest="" at=0
    for u in $(units); do
      t=$(systemctl show -p ActiveEnterTimestampMonotonic --value "$u")
      [ "\${t:-0}" -gt "$at" ] && { at=$t; newest=$u; }
    done
    [ -n "$newest" ] || exit 0
    id=\${newest#pixie-build-}; id=\${id%.service}
    echo "pixie: available memory \${avail} MB is below ${FLOOR_MB} MB; stopping the newest build" >> "$ROOT/builds/$id/log"
    touch "$ROOT/builds/$id/floor"
    systemctl stop --no-block "$newest"
    ;;
  gc)
    # A build removes the image it pushed, so an image here is a leftover (GH-978): gc marks one when it first
    # sees it, and one still here a day later goes, unless a container still uses it.
    mkdir -p "$ROOT/images"
    ids=$(docker image ls -q --no-trunc | sort -u)
    for id in $ids; do
      m="$ROOT/images/\${id#sha256:}"
      [ -e "$m" ] || touch "$m"
      [ -n "$(find "$m" -mmin +1440)" ] || continue
      refs=$(docker image inspect -f '{{range .RepoTags}}{{.}} {{end}}' "$id")
      if [ -n "$refs" ]; then for r in $refs; do docker rmi "$r" >/dev/null 2>&1; done; else docker rmi "$id" >/dev/null 2>&1; fi
      docker image inspect "$id" >/dev/null 2>&1 || rm -f "$m"
    done
    for m in "$ROOT/images"/*; do
      [ -e "$m" ] || continue
      printf '%s\\n' "$ids" | grep -qx "sha256:$(basename "$m")" || rm -f "$m"
    done
    live=" $(units | tr '\\n' ' ') "
    for d in $(find "$ROOT/builds" -mindepth 1 -maxdepth 1 -type d -mtime +14 2>/dev/null); do
      case "$live" in *" pixie-build-$(basename "$d").service "*) continue ;; esac
      rm -rf "$d"
    done
    for c in $(docker ps -aq --filter label=pixie.service); do
      docker run --rm --network none -m 32m --volumes-from "$c" busybox:1.37 \\
        find /data/pixie/builds -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} + >/dev/null 2>&1
    done
    ;;
  firewall)
    iptables -N DOCKER-USER 2>/dev/null
    iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null || iptables -I DOCKER-USER 1 -d 169.254.169.254/32 -j DROP
    iptables -N PIXIE-INPUT 2>/dev/null || iptables -F PIXIE-INPUT
    iptables -A PIXIE-INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
    iptables -A PIXIE-INPUT -j DROP
    iptables -C INPUT -i docker0 -j PIXIE-INPUT 2>/dev/null || iptables -I INPUT 1 -i docker0 -j PIXIE-INPUT
    ;;
  allow-port)
    case "\${2:-}" in ''|*[!0-9]*) echo "allow-port needs a port number" >&2; exit 2 ;; esac
    iptables -C PIXIE-INPUT -p tcp --dport "$2" -j ACCEPT 2>/dev/null || iptables -I PIXIE-INPUT 1 -p tcp --dport "$2" -j ACCEPT
    ;;
  set-idle)
    case "\${2:-}" in ''|*[!0-9]*) echo "set-idle needs a number of minutes" >&2; exit 2 ;; esac
    echo "IDLE_MINUTES=$2" > "$ENVF"
    ;;
  *)
    echo "usage: builder.sh idle | floor | gc | firewall | allow-port PORT | set-idle MINUTES" >&2
    exit 2
    ;;
esac
`;

/** One systemd timer and the service it runs, `builder.sh <cmd>`. */
function timer(cmd: string, every: string, accuracy: string): string {
  const name = `pixie-builder-${cmd}`;
  return `cat > /etc/systemd/system/${name}.service <<'EOF'
[Unit]
Description=pixie builder ${cmd}
[Service]
Type=oneshot
ExecStart=${BUILDER_SH} ${cmd}
EOF
cat > /etc/systemd/system/${name}.timer <<'EOF'
[Unit]
Description=pixie builder ${cmd} every ${every}
[Timer]
OnBootSec=${every}
OnUnitActiveSec=${every}
AccuracySec=${accuracy}
[Install]
WantedBy=timers.target
EOF`;
}

export interface BuilderBootstrapInput {
  hostKey: string;
  hostKeyPub: string;
  clientKeyPub: string;
  idleMinutes: number;
  /** Minutes after boot at which the VM shuts down, and so terminates, whatever runs: its build's deadline and a margin. */
  shutdownMinutes: number;
  /** The registry builds push to, through the instance role and the ECR credential helper. */
  registry: string;
  /** With `token`, the builder's role reaches no registry: the executor writes a token before each build, and no helper is set up. */
  registryLogin?: "role" | "token";
}

/**
 * The builder's user-data. The idle timer is armed before anything else is installed, so the builder
 * never runs unattended; the firewall is in place before Docker starts, at this boot and every later one.
 */
export function builderUserData(b: BuilderBootstrapInput): string {
  return `#!/bin/bash
set -euo pipefail
install -d -m 0755 ${STATE_DIR} /opt/pixie

# 1. The idle timer first (design §12.2).
cat > ${BUILDER_SH} ${heredoc("PIXIE_BUILDER_SH", BUILDER_SCRIPT)}
chmod 0755 ${BUILDER_SH}
cat > ${HOST_SH} ${heredoc("PIXIE_HOST_SH", HOST_SCRIPT)}
chmod 0755 ${HOST_SH}
${BUILDER_SH} set-idle ${b.idleMinutes}
${timer("idle", "1min", "10s")}
${timer("floor", "5s", "1s")}
${timer("gc", "1h", "5min")}
systemctl daemon-reload
systemctl enable --now pixie-builder-idle.timer pixie-builder-floor.timer pixie-builder-gc.timer
${PEAK_UNIT}
shutdown -h +${b.shutdownMinutes} "pixie: the build's deadline passed"

# 2. Pinned host key and the executor's client key (design §9.3).
${sshKeys(b)}

# 3. The builder's state, on the root disk.
install -d -m 0755 -o ${HOST_USER} -g ${HOST_USER} ${BUILDER_ROOT}
echo 'd ${STAGE_DIR} 0700 ${HOST_USER} ${HOST_USER} -' > /etc/tmpfiles.d/pixie-stage.conf
systemd-tmpfiles --create /etc/tmpfiles.d/pixie-stage.conf

# 4. The firewall before Docker, at every boot (design §14.4), then Docker.
cat > /etc/systemd/system/pixie-builder-firewall.service <<'EOF'
[Unit]
Description=pixie builder firewall
Before=docker.service
[Service]
Type=oneshot
ExecStart=${BUILDER_SH} firewall
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
EOF
install -d /etc/docker /etc/systemd/system/docker.service.d
cat > /etc/docker/daemon.json ${heredoc("PIXIE_DAEMON_JSON", DAEMON_JSON)}
printf '[Unit]\\nAfter=pixie-builder-firewall.service\\n' > /etc/systemd/system/docker.service.d/pixie.conf
systemctl daemon-reload
systemctl enable --now pixie-builder-firewall.service
export DEBIAN_FRONTEND=noninteractive
curl -fsSL https://get.docker.com | sh
usermod -aG docker ${HOST_USER}
apt-get install -y -q jq
${b.registryLogin === "token" ? "" : ecrLogin([b.registry])}
# 5. Drop cloud-init's copies of this script: they hold the host key (design §13).
${scrubEveryBoot()}
# The instance that bootstrapped, which the per-boot scrub compares with the running one.
cat ${CLOUD_DIR}/data/instance-id > ${STATE_DIR}/bootstrapped
`;
}
