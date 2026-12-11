/**
 * The builder VM's host side (design §5.7 The builder VM, §12.2, §14.4): builder.sh run for real against
 * a sandbox, with systemctl, shutdown, docker and iptables replaced by recorders on PATH; and the
 * user-data and daemon.json it is installed with.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { BUILDER_SCRIPT, builderUserData, DAEMON_JSON } from "../src/runtime/ec2/builder-bootstrap.js";

let box: string;
const calls = () => (existsSync(join(box, "calls")) ? readFileSync(join(box, "calls"), "utf8").trim().split("\n").filter(Boolean) : []);
const fake = (name: string, body: string) => {
  writeFileSync(join(box, "bin", name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(box, "bin", name), 0o755);
};
const ago = (path: string, seconds: number) => {
  const t = Date.now() / 1000 - seconds;
  utimesSync(path, t, t);
};
const mark = (name: string, secondsAgo: number) => {
  writeFileSync(join(box, "root", name), "");
  ago(join(box, "root", name), secondsAgo);
};
const sh = (...args: string[]) => {
  writeFileSync(join(box, "builder.sh"), BUILDER_SCRIPT);
  return spawnSync("bash", [join(box, "builder.sh"), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${join(box, "bin")}:${process.env.PATH}`, PIXIE_BUILDER_ROOT: join(box, "root"), PIXIE_STATE_DIR: join(box, "state"),
      PIXIE_BUILDER_ENV: join(box, "builder.env"), PIXIE_MEMINFO: join(box, "meminfo"), PIXIE_UPTIME: join(box, "uptime"), BOX: box,
    },
  });
};
/** Units the fake systemctl lists as active, with the monotonic time each became active. */
const units = (u: Record<string, number>) => {
  writeFileSync(join(box, "units"), Object.keys(u).map((n) => `${n} loaded active running build`).join("\n"));
  for (const [n, t] of Object.entries(u)) writeFileSync(join(box, "ts", n), String(t));
};

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "builder-sh-"));
  for (const d of ["bin", "root/builds", "state", "ts"]) mkdirSync(join(box, d), { recursive: true });
  writeFileSync(join(box, "state/bootstrapped"), "");
  writeFileSync(join(box, "uptime"), "86400.00 1.00\n");
  writeFileSync(join(box, "builder.env"), "IDLE_MINUTES=5\n");
  writeFileSync(join(box, "units"), "");
  fake("shutdown", `echo "shutdown $*" >> "$BOX/calls"`);
  fake("systemctl", `case "$1" in
  list-units) cat "$BOX/units" ;;
  show) cat "$BOX/ts/\${@: -1}" ;;
  *) echo "systemctl $*" >> "$BOX/calls" ;;
esac`);
  // The metadata endpoint and the EC2 API: unreachable unless a test writes $BOX/imds. The StopInstances call is
  // recorded in calls, in order with shutdown; its arguments and stdin go to $BOX/ec2, its exit code from $BOX/ec2-status.
  fake("curl", `url="\${@: -1}"
case "$url" in
  */latest/api/token) [ -f "$BOX/imds" ] || exit 7; case " $* " in *" -X PUT "*) echo tok ;; *) exit 22 ;; esac ;;
  */latest/meta-data/*)
    [ -f "$BOX/imds" ] || exit 7
    case " $* " in *"X-aws-ec2-metadata-token: tok"*) ;; *) exit 22 ;; esac
    case "\${url#*/latest/meta-data/}" in
      instance-id) echo i-0b1 ;;
      placement/region) echo us-east-2 ;;
      iam/security-credentials/) echo pixie-envd-builder ;;
      iam/security-credentials/pixie-envd-builder) printf '{\n  "Code" : "Success",\n  "AccessKeyId" : "ASIAKEY",\n  "SecretAccessKey" : "s3cr3t/+key",\n  "Token" : "sess/token=="\n}\n' ;;
      *) exit 22 ;;
    esac ;;
  https://ec2.*)
    { echo "argv: $*"; echo "stdin:"; cat; } > "$BOX/ec2"
    for a in "$@"; do case "$a" in Action=*) q=$a ;; esac; done
    act=\${q#Action=}; id=\${q#*InstanceId.1=}
    action="\${act%%&*} \${id%%&*}"
    echo "ec2 $action" >> "$BOX/calls"
    exit "$(cat "$BOX/ec2-status" 2>/dev/null || echo 0)" ;;
  *) exit 6 ;;
esac`);
  fake("docker", `echo "docker $*" >> "$BOX/calls"; [ "$1 $2" = "ps -aq" ] && cat "$BOX/services" 2>/dev/null; true`);
  fake("iptables", `echo "iptables $*" >> "$BOX/calls"; case " $* " in *" -C "*|*" -N "*) exit 1 ;; esac`);
});

describe("builder.sh idle (BLD-12)", () => {
  it("shuts the builder down when no build runs and nothing was queued for idle_minutes", () => {
    mark("last-queued", 6 * 60);
    mark("last-contact", 6 * 60);
    expect(sh("idle").status).toBe(0);
    expect(calls()).toEqual(["shutdown -h now pixie: idle"]);
    expect(readFileSync(join(box, "root/stopped-reason"), "utf8")).toMatch(/idle for 5 minutes/);
  });

  it("keeps it up while a build was queued within idle_minutes", () => {
    mark("last-queued", 2 * 60);
    mark("last-contact", 2 * 60);
    sh("idle");
    expect(calls()).toEqual([]);
  });

  it("keeps it up while a pixie-build unit runs, however long ago it was queued", () => {
    units({ "pixie-build-bld_a.service": 1 });
    mark("last-queued", 60 * 60);
    mark("last-contact", 60);
    sh("idle");
    expect(calls()).toEqual([]);
  });

  it("shuts it down after 30 minutes without contact from envd, whatever is running", () => {
    units({ "pixie-build-bld_a.service": 1 });
    mark("last-queued", 60);
    mark("last-contact", 31 * 60);
    sh("idle");
    expect(calls()).toEqual(["shutdown -h now pixie: no contact"]);
  });

  it("counts a builder just started from its boot, not from markers it kept while stopped", () => {
    writeFileSync(join(box, "uptime"), "100.00 1.00\n");
    mark("last-queued", 3 * 86400);
    mark("last-contact", 3 * 86400);
    sh("idle");
    expect(calls()).toEqual([]);
  });

  it("while it bootstraps, applies only the 30-minute limit counted from boot", () => {
    execFileSync("rm", [join(box, "state/bootstrapped")]);
    writeFileSync(join(box, "uptime"), "600.00 1.00\n");
    sh("idle");
    expect(calls()).toEqual([]);
    writeFileSync(join(box, "uptime"), "1900.00 1.00\n");
    sh("idle");
    expect(calls()).toEqual(["shutdown -h now pixie: bootstrap never finished"]);
  });

  it("shuts down without stopping itself through the EC2 API: its shutdown behaviour terminates it, and its disk goes with it (GH-983)", () => {
    writeFileSync(join(box, "imds"), "");
    mark("last-queued", 6 * 60);
    mark("last-contact", 6 * 60);
    expect(sh("idle").status).toBe(0);
    expect(calls()).toEqual(["shutdown -h now pixie: idle"]);
    expect(existsSync(join(box, "ec2"))).toBe(false);
  });

  it("set-idle writes the operator profile's idle_minutes, and refuses anything but a number", () => {
    expect(sh("set-idle", "12").status).toBe(0);
    expect(readFileSync(join(box, "builder.env"), "utf8")).toBe("IDLE_MINUTES=12\n");
    expect(sh("set-idle", "5; rm -rf /").status).toBe(2);
  });
});

describe("builder.sh floor (BLD-8)", () => {
  it("stops the newest build unit when available memory falls below 2 GB, and marks it for memory_floor", () => {
    writeFileSync(join(box, "meminfo"), "MemTotal: 65000000 kB\nMemAvailable: 1500000 kB\n");
    units({ "pixie-build-bld_old.service": 100, "pixie-build-bld_new.service": 200 });
    for (const id of ["bld_old", "bld_new"]) mkdirSync(join(box, "root/builds", id));
    sh("floor");
    expect(calls()).toEqual(["systemctl stop --no-block pixie-build-bld_new.service"]);
    expect(existsSync(join(box, "root/builds/bld_new/floor"))).toBe(true);
    expect(existsSync(join(box, "root/builds/bld_old/floor"))).toBe(false);
    expect(readFileSync(join(box, "root/builds/bld_new/log"), "utf8")).toMatch(/below 2048 MB; stopping the newest build/);
  });

  it("leaves every build running while 2 GB or more is available", () => {
    writeFileSync(join(box, "meminfo"), "MemAvailable: 4000000 kB\n");
    units({ "pixie-build-bld_a.service": 100 });
    sh("floor");
    expect(calls()).toEqual([]);
  });
});

describe("builder.sh gc (BLD-18)", () => {
  it("prunes images unused for 7 days, build directories after 14 days unless their unit runs, and services' token directories after 7", () => {
    for (const [id, days] of [["bld_old", 15], ["bld_new", 3], ["bld_recent", 13.9], ["bld_live", 15]] as const) {
      mkdirSync(join(box, "root/builds", id));
      writeFileSync(join(box, "root/builds", id, "log"), "x");
      ago(join(box, "root/builds", id), days * 86400);
    }
    units({ "pixie-build-bld_live.service": 1 });
    writeFileSync(join(box, "services"), "c1\n");
    sh("gc");
    expect(existsSync(join(box, "root/builds/bld_old"))).toBe(false);
    expect(existsSync(join(box, "root/builds/bld_new"))).toBe(true);
    // Just under 14 days, its log stays.
    expect(existsSync(join(box, "root/builds/bld_recent"))).toBe(true);
    expect(existsSync(join(box, "root/builds/bld_live"))).toBe(true);
    expect(calls()).toContain("docker run --rm --network none -m 32m --volumes-from c1 busybox:1.37 find /data/pixie/builds -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} +");
  });

  it("removes an image a day after it first sees it, since a build removes its own (GH-978), unless a container uses it", () => {
    // Images as `id tag...`; `inuse` lists the ones a container holds, which docker rmi refuses.
    writeFileSync(join(box, "images"), ["sha256:old reg/rbb/a:1", "sha256:fresh reg/rbb/b:1 reg/rbb/b:2", "sha256:unseen reg/rbb/c:1", "sha256:busy svc:1"].join("\n") + "\n");
    writeFileSync(join(box, "inuse"), "sha256:busy\n");
    fake("docker", `echo "docker $*" >> "$BOX/calls"
case "$1 $2" in
  "image ls") cut -d' ' -f1 "$BOX/images" ;;
  "image inspect") id=\${@: -1}; line=$(grep "^$id " "$BOX/images") || exit 1; echo "\${line#* } " ;;
  rmi*) grep -qx "$(grep -F " $2" "$BOX/images" | cut -d' ' -f1)" "$BOX/inuse" && exit 1
        sed -i "s# $2##; /^[^ ]*$/d" "$BOX/images" ;;
esac
true`);
    mkdirSync(join(box, "root/images"));
    // First seen over a day ago: a leftover, so it goes.
    mark("images/old", 1.1 * 86400);
    // First seen under a day ago: it stays for now.
    mark("images/fresh", 0.9 * 86400);
    mark("images/busy", 2 * 86400);
    mark("images/gone", 2 * 86400);
    sh("gc");
    expect(calls()).not.toContainEqual(expect.stringMatching(/docker image prune/));
    expect(calls()).toContain("docker rmi reg/rbb/a:1");
    expect(calls()).not.toContainEqual(expect.stringMatching(/docker rmi reg\/rbb\/(b|c)/));
    const left = readFileSync(join(box, "images"), "utf8").trim().split("\n").map((l) => l.split(" ")[0]);
    expect(left).toEqual(["sha256:fresh", "sha256:unseen", "sha256:busy"]);
    // The unseen image is marked when gc first sees it; the removed one's and the vanished image's marks go.
    expect(["old", "fresh", "unseen", "busy", "gone"].filter((n) => existsSync(join(box, "root/images", n)))).toEqual(["fresh", "unseen", "busy"]);
  });
});

describe("builder.sh firewall (BLD-6)", () => {
  it("drops the metadata endpoint for containers and everything docker0 reaches on the host, then opens service ports one by one", () => {
    sh("firewall");
    expect(calls()).toEqual([
      "iptables -N DOCKER-USER",
      "iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP",
      "iptables -I DOCKER-USER 1 -d 169.254.169.254/32 -j DROP",
      "iptables -N PIXIE-INPUT",
      "iptables -F PIXIE-INPUT",
      "iptables -A PIXIE-INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
      "iptables -A PIXIE-INPUT -j DROP",
      "iptables -C INPUT -i docker0 -j PIXIE-INPUT",
      "iptables -I INPUT 1 -i docker0 -j PIXIE-INPUT",
    ]);
    execFileSync("rm", [join(box, "calls")]);
    expect(sh("allow-port", "40123").status).toBe(0);
    expect(calls()).toEqual(["iptables -C PIXIE-INPUT -p tcp --dport 40123 -j ACCEPT", "iptables -I PIXIE-INPUT 1 -p tcp --dport 40123 -j ACCEPT"]);
    expect(sh("allow-port", "1 -j ACCEPT; true").status).toBe(2);
  });
});

describe("the builder's bootstrap (BLD-3)", () => {
  const ud = builderUserData({ hostKey: "-----BEGIN KEY-----\nk\n-----END KEY-----", hostKeyPub: "ssh-ed25519 AAA host", clientKeyPub: "ssh-ed25519 BBB c", idleMinutes: 7, shutdownMinutes: 95, registry: "123456789012.dkr.ecr.us-east-2.amazonaws.com" });

  it("writes daemon.json with the containerd image store, which lets builds export their cache to the registry (GH-983), BuildKit's cache kept to 300GB and 7 days unused, and icc off", () => {
    const d = JSON.parse(DAEMON_JSON) as Record<string, any>;
    expect(d.features).toEqual({ "containerd-snapshotter": true });
    expect(d.icc).toBe(false);
    expect(d.builder.gc).toEqual({ enabled: true, defaultKeepStorage: "300GB", policy: [{ filter: ["unused-for=168h"] }, { keepStorage: "300GB", all: true }] });
    // Docker's data stays on the root disk, which goes with the VM (GH-983).
    expect(d["data-root"]).toBeUndefined();
    expect(ud).toContain(`cat > /etc/docker/daemon.json <<'PIXIE_DAEMON_JSON'\n${DAEMON_JSON}\nPIXIE_DAEMON_JSON`);
  });

  it("arms the idle timer and the build's deadline shutdown before anything is installed, and puts the firewall before Docker", () => {
    const at = (s: string) => {
      const i = ud.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(at("systemctl enable --now pixie-builder-idle.timer")).toBeLessThan(at("get.docker.com"));
    expect(at("/opt/pixie/builder.sh set-idle 7")).toBeLessThan(at("get.docker.com"));
    // A VM whose executor died shuts down, and so terminates, at its build's deadline at the latest (GH-983).
    expect(at('shutdown -h +95 "pixie: the build\'s deadline passed"')).toBeLessThan(at("get.docker.com"));
    expect(at("systemctl enable --now pixie-builder-firewall.service")).toBeLessThan(at("get.docker.com"));
    expect(ud).toContain("Before=docker.service");
    expect(ud).toContain("After=pixie-builder-firewall.service");
    // No data volume: the builder's state lives on the root disk.
    expect(ud).not.toContain("nvme-Amazon_Elastic_Block_Store");
    expect(ud).not.toContain("RequiresMountsFor");
    expect(ud).toContain("install -d -m 0755 -o ubuntu -g ubuntu /var/lib/pixie-builder");
    expect(ud).toContain('"123456789012.dkr.ecr.us-east-2.amazonaws.com":"ecr-login"');
    expect(spawnSync("bash", ["-n"], { input: ud }).status).toBe(0);
  });

  it("runs each timer on its period: idle every minute, floor every 5 seconds", () => {
    expect(ud).toMatch(/pixie builder idle every 1min\n\[Timer\]\nOnBootSec=1min\nOnUnitActiveSec=1min/);
    expect(ud).toMatch(/pixie builder floor every 5s\n\[Timer\]\nOnBootSec=5s\nOnUnitActiveSec=5s\nAccuracySec=1s/);
  });

  it("fits in EC2's 16 KB user-data", () => {
    expect(Buffer.byteLength(ud)).toBeLessThan(16 * 1024);
  });
});
