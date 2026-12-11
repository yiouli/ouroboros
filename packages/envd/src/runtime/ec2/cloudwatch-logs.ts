/** The stack's CloudWatch Logs group, for the executor's audit (ACX-6): one stream per executor instance. */
import type { LogSink } from "../../relay/audit.js";

export class CloudWatchLogSink implements LogSink {
  private ready: Promise<void> | null = null;
  private mod: Promise<typeof import("@aws-sdk/client-cloudwatch-logs")> | null = null;
  private client: { send(c: unknown): Promise<any> } | null = null;

  constructor(private readonly o: { region: string; group: string; stream: string }) {}

  private async sdk() {
    this.mod ??= import("@aws-sdk/client-cloudwatch-logs");
    const m = await this.mod;
    this.client ??= new m.CloudWatchLogsClient({ region: this.o.region }) as never;
    return { m, c: this.client! };
  }

  async put(events: { timestamp: number; message: string }[]): Promise<void> {
    const { m, c } = await this.sdk();
    this.ready ??= c.send(new m.CreateLogStreamCommand({ logGroupName: this.o.group, logStreamName: this.o.stream })).then(() => {}, (e: { name?: string }) => {
      if (e.name !== "ResourceAlreadyExistsException") { this.ready = null; throw e; }
    });
    await this.ready;
    // CloudWatch takes events in time order, at most 10,000 or about 1 MB per call.
    const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
    for (let i = 0; i < sorted.length; i += 500) {
      await c.send(new m.PutLogEventsCommand({ logGroupName: this.o.group, logStreamName: this.o.stream, logEvents: sorted.slice(i, i + 500) }));
    }
  }
}
