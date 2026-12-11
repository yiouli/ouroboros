/** Service units that keep envd running (design §8.3, T13). Pure: tested by snapshot. */

/** `path` is the installing shell's PATH, so the service finds what that shell finds (the AWS CLI and Session Manager plugin for EC2). */
export interface ServiceInput { node: string; envd: string; stateDir: string; home: string; path?: string }

export function serviceUnit(platform: NodeJS.Platform, s: ServiceInput): { name: string; content: string } {
  if (platform === "darwin") {
    return {
      name: "com.pixie.envd.plist",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.pixie.envd</string>
  <key>ProgramArguments</key>
  <array><string>${xml(s.node)}</string><string>${xml(s.envd)}</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PIXIE_ENV_HOME</key><string>${xml(s.stateDir)}</string>
    <key>PATH</key><string>${xml(s.path ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardErrorPath</key><string>${xml(s.stateDir)}/envd.stderr.log</string>
</dict>
</plist>
`,
    };
  }
  return {
    name: "pixie-envd.service",
    content: `[Unit]
Description=Pixie Environments daemon (envd)
After=network-online.target docker.service

[Service]
Type=simple
Environment=PIXIE_ENV_HOME=${s.stateDir}
${s.path ? `Environment="PATH=${s.path}"\n` : ""}ExecStart=${s.node} ${s.envd}
Restart=on-failure
RestartSec=5
# envd stops its jobs cleanly; remote hosts keep their own self-stop timers.
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=default.target
`,
  };
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
