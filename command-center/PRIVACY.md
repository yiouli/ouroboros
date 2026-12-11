# Privacy and Network Communication

Command Center is designed with privacy in mind:

- **Localhost-Only Communication**: The application runs a web client and API server on localhost, communicating exclusively between your browser and the local server
- **Anthropic API Access**: Every session runs Claude Code's own command line (`claude -p`) on this machine's stored login, and Claude Code talks to the Anthropic API itself
- **Slack**: When the command center is set up with Slack, it connects to your workspace through Slack's APIs (Socket Mode and the Web API) with the app's own tokens, to reach you in direct messages from its bot. Without Slack settings, nothing is sent to Slack
- **No Tracking or Telemetry**: The application does not collect crash reports, usage statistics, or any other telemetry. Tracking for Claude Code itself follows the settings configured in Claude Code's own configuration
- **Network Isolation**: The application functions correctly with network access restricted to the Anthropic API, Slack (when set up with it) and the localhost port

If you have concerns about network access, you can verify that the application only communicates with the Anthropic API, Slack and localhost by monitoring network traffic.
