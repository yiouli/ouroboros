/**
 * What a new environment VM runs at first boot (design §8.2, §9.3, §13), and the on-host helper the
 * executor calls over SSH. Pure: tested by snapshot.
 */

export const HOST_USER = "ubuntu";
export const HOST_SH = "/opt/pixie/host.sh";
export const STATE_DIR = "/var/lib/pixie";
/** The most memory and disk the VM used since it booted, as `host.sh sample` keeps them: on tmpfs, so a boot starts it again. */
export const PEAK_FILE = "/run/pixie-peak";
export const CLOUD_DIR = "/var/lib/cloud";

/**
 * `stop_self`, a shell function that stops this instance through the EC2 API: a StopInstances call on its own
 * id, which AWS records and bills from, where an OS shutdown alone leaves no such call (decisions.md
 * 2026-10-30). The id, region and the instance role's credentials come from IMDSv2; curl signs the request
 * (SigV4, curl 7.75 and later; Ubuntu 24.04 has 8.5). The credentials reach curl on stdin, never its
 * arguments. Every step has a short timeout, and any failure returns non-zero for the caller's fallback.
 */
export const SELF_STOP = `stop_self() {
  local imds=http://169.254.169.254 tok id region role creds
  tok=$(curl -sf -m 2 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' "$imds/latest/api/token") || return 1
  md() { curl -sf -m 2 -H "X-aws-ec2-metadata-token: $tok" "$imds/latest/meta-data/$1"; }
  id=$(md instance-id) && region=$(md placement/region) && role=$(md iam/security-credentials/ | head -n 1) || return 1
  creds=$(md "iam/security-credentials/$role") || return 1
  field() { printf '%s\\n' "$creds" | sed -n "s/.*\\"$1\\" *: *\\"\\([^\\"]*\\)\\".*/\\1/p"; }
  printf 'user = "%s:%s"\\nheader = "x-amz-security-token: %s"\\n' "$(field AccessKeyId)" "$(field SecretAccessKey)" "$(field Token)" |
    curl -sf -m 10 -K - --aws-sigv4 "aws:amz:$region:ec2" -o /dev/null \\
      -d "Action=StopInstances&InstanceId.1=$id&Version=2016-11-15" "https://ec2.$region.amazonaws.com/"
}`;

/**
 * `host.sh` on the VM:
 *   arm <epoch-seconds>   schedule poweroff at that time (re-armable); prints the armed time
 *   expiry                prints the armed time, or nothing when no shutdown is scheduled
 *   scrub [--boot]        deletes cloud-init's cached files that hold a private key (the user-data and
 *                         what cloud-init derived from it); cloud-init writes them again at every boot.
 *                         With --boot, as the per-boot script runs it, it waits until this instance's own
 *                         user-data has run: a VM restored from another's disk boots with that one's marker
 *   sample                keeps in PEAK_FILE the most memory in use (less what the kernel can reclaim, such as file
 *                         cache) and the most root disk used since boot, in bytes; PEAK_UNIT runs it every 15 s
 *   peaks                 samples once more, then prints PEAK_FILE's two numbers and the kernel's count of processes
 *                         killed for memory since boot, on one line
 *   self-stop             at a poweroff (not a reboot), StopInstances on this instance first, so the idle expiry's
 *                         scheduled shutdown is a stop AWS records; pixie-self-stop.service runs it as the VM
 *                         shuts down, before the network goes. It never fails the shutdown.
 */
export const HOST_SCRIPT = `#!/bin/sh
set -eu
state=${STATE_DIR}
cloud=${CLOUD_DIR}
${SELF_STOP}
case "\${1:-}" in
  arm)
    until="$2"
    now=$(date +%s)
    mins=$(( (until - now + 59) / 60 ))
    [ "$mins" -lt 1 ] && mins=1
    shutdown -c 2>/dev/null || true
    shutdown -h "+$mins" "pixie: idle expiry" >/dev/null 2>&1
    echo "$until" > "$state/expiry"
    cat "$state/expiry"
    ;;
  expiry)
    if [ -f /run/systemd/shutdown/scheduled ] && [ -f "$state/expiry" ]; then cat "$state/expiry"; fi
    ;;
  scrub)
    if [ "\${2:-}" = --boot ] && [ "$(cat "$state/bootstrapped" 2>/dev/null)" != "$(cat "$cloud/data/instance-id" 2>/dev/null)" ]; then exit 0; fi
    grep -rlZ -e "PRIVATE KEY-----" "$cloud/instance/" "$cloud/instances/" 2>/dev/null | xargs -0 -r rm -f --
    ;;
  sample)
    mem=$(awk '/^MemTotal:/ {t = $2} /^MemAvailable:/ {a = $2} END {printf "%d", (t - a) * 1024}' /proc/meminfo)
    disk=$(df -B1 --output=used / | tail -n 1 | tr -d ' ')
    set -- $(cat ${PEAK_FILE} 2>/dev/null || echo "0 0")
    [ "$mem" -gt "$1" ] || mem=$1
    [ "$disk" -gt "$2" ] || disk=$2
    echo "$mem $disk" > ${PEAK_FILE}
    ;;
  peaks)
    sh "$0" sample
    echo "$(cat ${PEAK_FILE}) $(awk '$1 == "oom_kill" {print $2}' /proc/vmstat)"
    ;;
  self-stop)
    systemctl list-jobs --no-legend 2>/dev/null | grep -qE '(poweroff|halt)\\.target' || exit 0
    stop_self >/dev/null 2>&1 || true
    ;;
  *)
    echo "usage: host.sh arm EPOCH | expiry | scrub | sample | peaks | self-stop" >&2
    exit 2
    ;;
esac
`;

/**
 * The unit that makes any poweroff of an environment VM, the idle expiry's scheduled one above all, a
 * StopInstances call first: its ExecStop runs as the VM shuts down, and since it is ordered after the network,
 * before the network stops. Installed and started right after the stop timer is armed.
 */
export const SELF_STOP_UNIT = `cat > /etc/systemd/system/pixie-self-stop.service <<'PIXIE_UNIT'
[Unit]
Description=pixie: a poweroff stops this instance through the EC2 API first
Wants=network-online.target
After=network-online.target nss-lookup.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/true
ExecStop=${HOST_SH} self-stop
TimeoutStopSec=30
[Install]
WantedBy=multi-user.target
PIXIE_UNIT
systemctl daemon-reload
systemctl enable --now pixie-self-stop.service`;

/**
 * The timer that keeps PEAK_FILE, on environment and builder VMs alike: what a hosted service compares a claim with
 * (docs/hosted-envd-service/fit-size.md).
 */
export const PEAK_UNIT = `cat > /etc/systemd/system/pixie-peak.service <<'PIXIE_UNIT'
[Unit]
Description=pixie: the most memory and disk used since boot
[Service]
Type=oneshot
ExecStart=${HOST_SH} sample
PIXIE_UNIT
cat > /etc/systemd/system/pixie-peak.timer <<'PIXIE_UNIT'
[Unit]
Description=pixie: the most memory and disk used since boot, every 15 s
[Timer]
OnBootSec=15s
OnUnitActiveSec=15s
AccuracySec=1s
[Install]
WantedBy=timers.target
PIXIE_UNIT
systemctl daemon-reload
systemctl enable --now pixie-peak.timer`;

export interface BootstrapInput {
  /** The per-env host private key (ed25519, OpenSSH format) and its public line. */
  hostKey: string;
  hostKeyPub: string;
  /** The executor's per-env client public key. */
  clientKeyPub: string;
  /** Epoch seconds the self-stop timer fires at. */
  expiryUntil: number;
  /** Private ECR registries the VM's Docker pulls from with its instance role (`runtimes.ec2.ecr_registries`). */
  ecrRegistries?: string[];
}

/** `<account>.dkr.ecr.<region>.amazonaws.com`, the only registry form `ecr_registries` accepts. */
export const ECR_REGISTRY = /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com$/;

/** Docker on the VM pulls from these registries through the ECR credential helper, with the instance role. */
export function ecrLogin(registries: string[]): string {
  if (!registries.length) return "";
  for (const r of registries) if (!ECR_REGISTRY.test(r)) throw new Error(`not an ECR registry: ${r}`);
  const cfg = JSON.stringify({ credHelpers: Object.fromEntries(registries.map((r) => [r, "ecr-login"])) });
  return `apt-get install -y -q amazon-ecr-credential-helper
install -d -m 0700 -o ${HOST_USER} -g ${HOST_USER} /home/${HOST_USER}/.docker
echo '${cfg}' > /home/${HOST_USER}/.docker/config.json
chown ${HOST_USER}:${HOST_USER} /home/${HOST_USER}/.docker/config.json
`;
}

/**
 * The user-data script. Order matters: the self-stop timer is armed before anything is installed, so
 * the VM never runs without one; the cached user-data (which holds the host key) is deleted at the end,
 * and again at every later boot.
 */
/** A quoted heredoc: `cat > f ${heredoc("TAG", body)}` writes body as is, with nothing expanded. */
export const heredoc = (tag: string, body: string) => `<<'${tag}'\n${body.replace(/\n?$/, "\n")}${tag}`;

/** The pinned host key and the executor's client key (design §9.3). */
export function sshKeys(b: Pick<BootstrapInput, "hostKey" | "hostKeyPub" | "clientKeyPub">): string {
  return `rm -f /etc/ssh/ssh_host_*
cat > /etc/ssh/ssh_host_ed25519_key ${heredoc("PIXIE_HOST_KEY", b.hostKey)}
chmod 0600 /etc/ssh/ssh_host_ed25519_key
echo '${b.hostKeyPub.trim()}' > /etc/ssh/ssh_host_ed25519_key.pub
printf 'HostKey /etc/ssh/ssh_host_ed25519_key\\nPasswordAuthentication no\\n' > /etc/ssh/sshd_config.d/00-pixie.conf
install -d -m 0700 -o ${HOST_USER} -g ${HOST_USER} /home/${HOST_USER}/.ssh
echo '${b.clientKeyPub.trim()}' > /home/${HOST_USER}/.ssh/authorized_keys
chown ${HOST_USER}:${HOST_USER} /home/${HOST_USER}/.ssh/authorized_keys
chmod 0600 /home/${HOST_USER}/.ssh/authorized_keys
systemctl restart ssh || systemctl restart sshd`;
}

/** Drops cloud-init's cached copies of the user-data, which hold the host key, now and at every later boot. */
export function scrubEveryBoot(): string {
  return `install -d -m 0755 ${CLOUD_DIR}/scripts/per-boot
printf '#!/bin/sh\\nexec ${HOST_SH} scrub --boot\\n' > ${CLOUD_DIR}/scripts/per-boot/pixie-scrub
chmod 0755 ${CLOUD_DIR}/scripts/per-boot/pixie-scrub
${HOST_SH} scrub`;
}

export function userData(b: BootstrapInput): string {
  return `#!/bin/bash
set -euo pipefail
install -d -m 0755 ${STATE_DIR} /opt/pixie
# A disk restored from another VM's snapshot carries that VM's marker; this instance writes its own at the end.
rm -f ${STATE_DIR}/bootstrapped

# 1. Self-stop timer first (design §8.2), and the unit that makes its poweroff a StopInstances call.
cat > ${HOST_SH} ${heredoc("PIXIE_HOST_SH", HOST_SCRIPT)}
chmod 0755 ${HOST_SH}
${HOST_SH} arm ${b.expiryUntil}
${SELF_STOP_UNIT}
${PEAK_UNIT}

# 2. Pinned host key and the executor's client key (design §9.3).
${sshKeys(b)}

# 3. Docker, Compose, git (the source sync) and rsync (the operator's overlays); kernel settings search clusters need.
export DEBIAN_FRONTEND=noninteractive
curl -fsSL https://get.docker.com | sh
usermod -aG docker ${HOST_USER}
apt-get install -y -q git rsync
sysctl -w vm.max_map_count=262144
echo 'vm.max_map_count=262144' > /etc/sysctl.d/99-pixie.conf
install -d -m 0755 -o ${HOST_USER} -g ${HOST_USER} /home/${HOST_USER}/pixie
${ecrLogin(b.ecrRegistries ?? [])}
# 4. Drop cloud-init's copies of this script: they hold the host key (design §13). cloud-init writes
#    them again each time the VM starts, so its per-boot script drops them on every later boot too.
${scrubEveryBoot()}
cat ${CLOUD_DIR}/data/instance-id > ${STATE_DIR}/bootstrapped
`;
}
