/* oxlint-disable no-restricted-imports */
/* Exception: chat.db sits in the relay's state folder and `claude agents` is polled outside any Effect fiber. */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ActionView,
  type ActivityView,
  createMessenger,
  type Logger,
  type MessageRef,
  type Messenger,
  type MessengerHandlers,
  type Overview,
  statePaths,
} from "@pixie/command-center-relay";
import { Context, Effect, Layer, Runtime } from "effect";
import { isSignedOutMessage, signedOutReply } from "../../../lib/signed-out/signedOut.ts";
import { EventBus } from "../events/services/EventBus.ts";
import { configuredProjectId } from "../project/functions/matchProject.ts";
import { ProjectRepository } from "../project/infrastructure/ProjectRepository.ts";
import { type ProjectSetting, SettingsFile } from "../project/services/SettingsFile.ts";
import { desktopEnv, sessionEnv } from "../runner/claudeProcess.ts";
import { RunRecordService } from "../runner/RunRecordService.ts";
import { isRunnerError, type RunnerRequest } from "../runner/SessionRunner.ts";
import {
  SessionRunnerService,
  transcriptModel,
  transcriptPermissionMode,
} from "../runner/SessionRunnerService.ts";
import {
  type AgentToolsHost,
  SUPERVISOR_AGENT,
  SUPERVISOR_AGENT_NAME,
} from "../supervisor/AgentTools.ts";
import { Ai, probeSignIn, spawnClaude } from "../supervisor/ai.ts";
import { Checks } from "../supervisor/Checks.ts";
import { OwnerThreads } from "../supervisor/OwnerThreads.ts";
import { sendToPeer } from "../supervisor/peers.ts";
import { ownerSessions, ProjectManager, runFailure } from "../supervisor/ProjectManager.ts";
import { type ProjectOverview, Reports } from "../supervisor/Reports.ts";
import { loadSupervisorSettings, obCommand } from "../supervisor/settings.ts";
import { SignIn } from "../supervisor/SignIn.ts";
import {
  obCommands,
  runOb,
  SnapshotCollector,
  waitingSessions,
  type WorkKey,
} from "../supervisor/Snapshot.ts";
import { Supervisor } from "../supervisor/Supervisor.ts";
import { SupervisorDb } from "../supervisor/SupervisorDb.ts";
import { obUpdates } from "../supervisor/Updates.ts";
import { SyncService } from "../sync/services/SyncService.ts";
import { writeAdminToken } from "./adminToken.ts";
import {
  Inbox,
  openChatDb,
  relaySessionIds,
  Requests,
  TakeoverPrompts,
  Threads,
  Turns,
} from "./ChatDb.ts";
import type { ChatLaunch } from "./chatLaunch.ts";
import { cleanUpLegacyChat } from "./LegacyChat.ts";
import {
  backgroundChanged,
  usageLimitChanged,
  parseTerminalAgents,
  sameTerminal,
  sessionStatus,
  type TerminalAgent,
} from "./sessionStatus.ts";
import { Approvals } from "./threads/Approvals.ts";
import { CatchUp } from "./threads/CatchUp.ts";
import { DeliveryRouter } from "./threads/DeliveryRouter.ts";
import { Dives } from "./threads/Dives.ts";
import { Interruptions } from "./threads/Interruptions.ts";
import { Mirror } from "./threads/Mirror.ts";
import { SettingsDialog, statusSettings } from "./threads/SettingsDialog.ts";
import { StatusLine } from "./threads/StatusLine.ts";
import {
  contextWindowEntries,
  readEntriesAfter,
  readTranscriptTail,
} from "./threads/transcriptEntries.ts";

/** How often `claude agents` is asked which sessions a terminal runs (design §10.1). */
const AGENTS_POLL_MS = 5000;
/** How long one sync of the project manager may run before it is stopped and tried again later. */
const PROJECT_MANAGER_TIMEOUT_MS = 30 * 60_000;

/** The sessions `claude agents --json` lists with their states, or null when the call fails or its answer is garbled. */
const listAgents = (claudeCommand: string): Promise<ReadonlyMap<string, TerminalAgent> | null> =>
  new Promise((resolve) => {
    execFile(claudeCommand, ["agents", "--json"], { timeout: AGENTS_POLL_MS }, (error, stdout) =>
      resolve(error === null ? parseTerminalAgents(stdout) : null),
    );
  });

/** A transcript read for a status line; a file that moved or vanished reads as nothing. */
const readOrNull = (read: (file: string) => string | null, file: string): string | null => {
  try {
    return read(file);
  } catch {
    return null;
  }
};

/**
 * Whether a stream-json assistant message came from a model call that went through: no error, and
 * not a placeholder Claude Code wrote itself (its model `<synthetic>`).
 */
const workedCall = (m: Record<string, unknown>): boolean => {
  const message: unknown = m["message"];
  const model =
    typeof message === "object" && message !== null && "model" in message ? message.model : null;
  return m["error"] === undefined && model !== "<synthetic>";
};

/** The text blocks of a stream-json assistant message, joined; "" for one of tool calls only. */
const assistantText = (m: Record<string, unknown>): string => {
  const message: unknown = m["message"];
  if (typeof message !== "object" || message === null || !("content" in message)) return "";
  const { content } = message;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: unknown) =>
      typeof b === "object" && b !== null && "type" in b && b.type === "text" && "text" in b
        ? String(b.text)
        : "",
    )
    .join("");
};

/** A project set up for the chat on this machine. */
type PublishedProject = { id: string; dir: string; name: string };

const toPublished = (projects: readonly ProjectSetting[]): PublishedProject[] =>
  projects.map((p) => ({
    id: configuredProjectId(p.dir),
    dir: p.dir,
    name: p.name,
  }));

/** The relay's logger interface over Effect's log. Message text never reaches it above debug. */
const effectLogger = (runtime: Runtime.Runtime<never>): Logger => {
  const at = (level: "debug" | "info" | "warn" | "error") => (msg: string) =>
    Runtime.runFork(runtime)(
      level === "error"
        ? Effect.logError(`[ChatBridge] ${msg}`)
        : level === "warn"
          ? Effect.logWarning(`[ChatBridge] ${msg}`)
          : level === "info"
            ? Effect.logInfo(`[ChatBridge] ${msg}`)
            : Effect.logDebug(`[ChatBridge] ${msg}`),
    );
  const logger: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    child: () => logger,
  };
  return logger;
};

/** Whether the chat side is connected, and as which bot: `GET /api/chat/status`. */
export type ChatStatus =
  | { connected: false }
  | { connected: true; botUserId: string; botHandle?: string };

/**
 * The service's chat side (design §12): the messenger, the dives and the owner's direct messages. It
 * holds the chat tokens and starts whenever the settings and tokens load.
 */
const make = (launch: ChatLaunch | undefined, deps: { messenger?: Messenger } = {}) =>
  Effect.gen(function* () {
    const runner = yield* SessionRunnerService;
    const runRecord = yield* RunRecordService;
    const projectRepository = yield* ProjectRepository;
    const syncService = yield* SyncService;
    const settingsFile = yield* SettingsFile;
    const eventBus = yield* EventBus;
    const runtime = yield* Effect.runtime<never>();
    const run = Runtime.runPromise(runtime);

    let messenger: Messenger | undefined;
    const cleanups: (() => void)[] = [];
    const terminal = new Map<string, TerminalAgent>();
    let latestSettings: readonly ProjectSetting[] = [];
    let ownerThreads: OwnerThreads | undefined;
    let agentTools: AgentToolsHost | undefined;
    /** One project's work from the supervisor's latest snapshot, once the supervisor runs. */
    let projectOverview: ((projectDir: string) => ProjectOverview | null) | undefined;
    let handlers:
      | {
          directMessage: (m: Parameters<MessengerHandlers["onDirectMessage"]>[0]) => void;
          diveClicked: NonNullable<MessengerHandlers["onDiveClicked"]>;
          liveClosed: NonNullable<MessengerHandlers["onLiveClosed"]>;
          dmButtonClicked: MessengerHandlers["onDmButtonClicked"];
          answer: (e: Parameters<MessengerHandlers["onRequestAnswer"]>[0]) => void;
          takeOver: (e: Parameters<MessengerHandlers["onTakeOverAnswered"]>[0]) => void;
          settingsClicked: (e: Parameters<MessengerHandlers["onSettingsClicked"]>[0]) => void;
          settingsSaved: (e: Parameters<MessengerHandlers["onSettingsSaved"]>[0]) => void;
          statusAsked: MessengerHandlers["onStatusAsked"];
          activityClicked: NonNullable<MessengerHandlers["onActivityClicked"]>;
          actionClicked: NonNullable<MessengerHandlers["onActionClicked"]>;
          actionReplied: NonNullable<MessengerHandlers["onActionReplied"]>;
        }
      | undefined;
    const waiting = new Set<string>();
    /** The open request of each session in `waiting`, for what the supervisor quotes it waits on. */
    const openRequests = new Map<string, RunnerRequest>();
    let chatStatus: ChatStatus = { connected: false };
    let statusLine: StatusLine | undefined;

    const start = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (launch === undefined || messenger !== undefined) {
          if (launch === undefined)
            yield* Effect.logInfo(
              "[ChatBridge] no chat settings or tokens: serving the web app without the chat",
            );
          return;
        }
        latestSettings = yield* settingsFile.load();
        const machine = launch.machine;
        messenger =
          deps.messenger ??
          createMessenger(launch.chat, {
            stateDir: launch.stateDir,
            machine,
            // The command center has one owner; their direct messages go to the supervisor.
            ...(launch.owners[0] === undefined ? {} : { owner: launch.owners[0] }),
            logger: effectLogger(runtime),
          });
        // `setup project` authenticates to this service with it (design §7.1).
        writeAdminToken(launch.stateDir);
        // The chat tool's own sign-in on this machine, when it has one, which the owner renews from the direct messages.
        const chatLogin = messenger.login;
        const chatDb = openChatDb(statePaths(launch.stateDir).chatDb);
        const threads = new Threads(chatDb);
        // A session's conversation is its dive, a thread in the owner's direct messages, which the
        // mirror, status line, approvals and notices post in while it is open (quiet-slack design).
        const conversations = threads;
        const turns = new Turns(chatDb);
        const requests = new Requests(chatDb);
        const live = () => ({
          runner: (id: string) => runner.state(id),
          terminal,
          waiting,
          request: (id: string) => openRequests.get(id) ?? null,
          cutOff: (id: string) => turns.isCutOff(id),
          waits: (id: string) => waitsDespiteBackground.has(id) && supervisorSettings().enabled,
        });
        // The sessions the supervisor's last snapshot shows waiting, whatever background work they have open (GH-98).
        let waitsDespiteBackground: ReadonlySet<string> = new Set();
        const projectsById = () => new Map(toPublished(latestSettings).map((p) => [p.id, p]));
        // A session is tracked when the chat side first asks for it, so its transcript is read then.
        const chatSession = (sessionId: string) =>
          run(
            syncService
              .track([sessionId])
              .pipe(Effect.andThen(projectRepository.getChatSession(sessionId))),
          );
        const lastEntry = new Map<string, Awaited<ReturnType<typeof chatSession>>>();
        const status = new StatusLine({
          messenger,
          threads: conversations,
          statusOf: (sessionId) => {
            const known = lastEntry.get(sessionId);
            return {
              status: sessionStatus(
                {
                  id: sessionId,
                  lastEntryKind: known?.lastEntryKind ?? "assistant_end",
                  backgroundSinceMs: known?.backgroundSinceMs ?? null,
                  usageLimit: known?.usageLimit ?? null,
                },
                live(),
              ),
              since: runner.state(sessionId)?.since ?? Date.now(),
              resetsAt: known?.usageLimit?.resetsAtMs ?? null,
              settings: statusSettings(sessionId, {
                inTerminal: terminal.has(sessionId),
                settings: runner.settings(sessionId),
                transcript: () => {
                  const file = known?.filePath;
                  return file === undefined
                    ? { model: null, permissionMode: null }
                    : {
                        model: readOrNull(transcriptModel, file),
                        permissionMode: readOrNull(transcriptPermissionMode, file),
                      };
                },
              }),
            };
          },
        });
        statusLine = status;
        const entriesOf = (sessionId: string, uuid: string | null) => {
          const found = lastEntry.get(sessionId);
          return found ? readEntriesAfter(found.filePath, uuid, machine) : [];
        };
        const originOf = (sessionId: string) =>
          runner.state(sessionId)?.origin === "web" ? ("web" as const) : ("terminal" as const);
        const catchUp = new CatchUp({
          messenger,
          threads: conversations,
          status,
          entriesAfter: entriesOf,
          originOf,
        });
        const mirror = new Mirror({
          messenger,
          threads: conversations,
          status,
          entriesAfter: (sessionId, uuid) => {
            const found = lastEntry.get(sessionId);
            return found ? readEntriesAfter(found.filePath, uuid, machine) : [];
          },
          originOf,
        });
        const report = (what: string) => (error: unknown) =>
          Runtime.runFork(runtime)(
            Effect.logWarning(`[ChatBridge] ${what} failed: ${String(error)}`),
          );
        const inbox = new Inbox(chatDb);
        const dives = new Dives({
          messenger,
          threads,
          owners: launch.owners,
          sessionOf: async (sessionId) => {
            const found = await chatSession(sessionId);
            return found === null
              ? null
              : { name: found.title, projectDir: projectsById().get(found.projectId)?.dir ?? "" };
          },
          // A new dive gets the recap, then its status line, waiting requests and cut-off notices.
          open: async (row) => {
            const found = await chatSession(row.session_id);
            lastEntry.set(row.session_id, found);
            await catchUp.recap(
              row,
              found === null ? [] : contextWindowEntries(found.filePath, machine),
            );
            await approvals.copyWaiting(row, runner.openRequests(row.session_id));
            await interruptions.owed(row.session_id);
          },
          log: (message) => Runtime.runFork(runtime)(Effect.logWarning(`[ChatBridge] ${message}`)),
        });
        dives.start();
        cleanups.push(() => dives.stop());
        const router = new DeliveryRouter({
          prompts: new TakeoverPrompts(chatDb),
          takeOver: (sessionId) => runner.takeOver(sessionId),
          takeOverIdle: (sessionId) => runner.takeOverIdle(sessionId),
          waitsFor: (sessionId) => runner.waitsFor(sessionId),
          answered: async (sessionId, outcome) =>
            ownerThreads?.takeOverAnswered(sessionId, outcome),
          messenger,
          threads,
          inbox,
          status,
          owners: launch.owners,
          send: async (sessionId, text) => {
            try {
              return await runner.send(sessionId, text, "chat");
            } catch (error) {
              if (isRunnerError(error)) return { error: error.kind, detail: error.detail };
              throw error;
            }
          },
          inTurn: (sessionId) => runner.state(sessionId)?.phase === "turn",
        });

        const interruptions = new Interruptions({
          messenger,
          threads: conversations,
          status,
          turns,
          inbox,
          requests,
          running: (sessionId) => runner.state(sessionId) !== null,
        });
        // The build's thread in the owner's direct messages, once the supervisor's reports exist (GH-1017).
        let buildThreadOf = (
          _sessionId: string,
        ): Promise<{ channel: string; root: string } | null> => Promise.resolve(null);
        const approvals = new Approvals({
          messenger,
          threads: conversations,
          status,
          owners: launch.owners,
          answer: (requestId, answer) => runner.answer(requestId, answer),
          requests,
          elsewhere: (sessionId) => buildThreadOf(sessionId),
        });
        const settingsDialog = new SettingsDialog({
          messenger,
          owners: launch.owners,
          settingsOf: (sessionId) => runner.settings(sessionId),
          inTerminal: (sessionId) => terminal.has(sessionId),
          setSettings: (sessionId, change) => runner.setSettings(sessionId, change),
        });
        // Filled in once the supervisor's reports exist, further down; until then none is ready.
        const summaries = {
          activity: (_workKey: string): ActivityView | null => null,
          action: (_at: MessageRef, _index: number): ActionView | null => null,
          overview: (): Overview | null => null,
          answerChanged: async (_key: WorkKey): Promise<void> => {},
        };
        handlers = {
          // Read at once from the supervisor's database: a chat tool takes the answer to a click only within seconds.
          statusAsked: (e) => {
            if (!launch.owners.includes(e.person.id))
              return { note: "Only the owner of this command center can use `/ob-status`." };
            const overview = summaries.overview();
            return overview === null
              ? { note: "The overview isn't ready yet. Try again in a minute." }
              : { overview };
          },
          // Read at once from the supervisor's database: a chat tool takes the answer to a click only within seconds.
          activityClicked: (e) => {
            const view = launch.owners.includes(e.person.id) ? summaries.activity(e.workKey) : null;
            if (view !== null)
              void dmMessenger
                .openActivity(e.trigger, view)
                .catch(report("opening a build's details"));
          },
          actionClicked: (e) => {
            const view = launch.owners.includes(e.person.id)
              ? summaries.action(e.at, e.index)
              : null;
            if (view !== null)
              void dmMessenger.openAction(e.trigger, view).catch(report("opening an action"));
          },
          actionReplied: (e) =>
            void ownerThreads?.typed(e).catch(report("passing on words typed in an action")),
          settingsClicked: (e) =>
            void settingsDialog.clicked(e).catch(report("opening a Settings dialog")),
          settingsSaved: (e) => {
            try {
              settingsDialog.saved(e);
            } catch (error) {
              report("saving a session's settings")(error);
            }
          },
          answer: (e) => void approvals.answered(e).catch(report("answering a request")),
          takeOver: (e) =>
            void router.takeOverAnswered(e).catch(report("answering a take-over question")),
          // The owner's message in a dive goes to its session; every other direct message to the supervisor.
          directMessage: (m) => {
            // The owner's answer to the chat tool's sign-in, replied in the thread that asked for it.
            if (chatLogin?.takes(m.thread.root) === true) {
              // Handled here, so the supervisor's catch-up after a reconnect doesn't answer it too.
              supervisorDb.markHandled(m.at.id, m.thread.root ?? null, Date.now(), m.sentAt);
              void chatLogin.reply(m.text).catch(report("finishing the chat tool's sign-in"));
              return;
            }
            const dive = dives.of(m.thread);
            if (dive === null)
              void ownerThreads?.message(m).catch(report("answering a direct message"));
            else {
              dives.active(dive.session_id);
              void handleMessage(m).catch(report("handling a dive's message"));
            }
          },
          diveClicked: (e) => void dives.clicked(e).catch(report("opening a dive")),
          liveClosed: (e) => dives.closed(e),
          dmButtonClicked: (e) =>
            void ownerThreads?.button(e).catch(report("taking a direct message's button")),
        };
        // Every owner message in a dive is handled once, live or read again after a reconnect.
        const handleMessage = async (m: Parameters<MessengerHandlers["onDirectMessage"]>[0]) => {
          if (inbox.isHandled(m.at.id)) return;
          await router.route(m);
        };
        // Messages an earlier build held for a terminal go out once, at the first connection.
        let drained = false;
        const drainOnce = () => {
          if (drained) return;
          drained = true;
          void router.drainPending().catch(report("delivering held messages"));
        };
        // The supervisor watches the sessions this command center started (supervisor design).
        let settingsProblems = "";
        const supervisorSettings = () => {
          const loaded = loadSupervisorSettings(launch.stateDir);
          // Each problem is logged once, not at every snapshot.
          const problems = loaded.problems.join("; ");
          if (problems !== settingsProblems && problems !== "")
            Runtime.runFork(runtime)(
              Effect.logWarning(`[Supervisor] supervisor.yaml: ${problems}`),
            );
          settingsProblems = problems;
          return loaded.settings;
        };
        // The owner's direct messages always go to the supervisor (supervisor design, "Owner's direct messages").
        // The loop always runs: `enabled` is read at every snapshot and every owner's message, so turning the
        // supervisor off or on in supervisor.yaml applies without a restart.
        const supervisorDb = SupervisorDb.open(join(launch.stateDir, "supervisor.db"));
        let stopSupervisor = () => {};
        cleanups.push(() => {
          stopSupervisor();
          supervisorDb.close();
        });
        // The session's transcript entries, from the end of its transcript ("" anchors nothing);
        // read from the index when nothing is cached, as in the first snapshot after a start.
        const transcriptEntries = async (sessionId: string) => {
          const file =
            lastEntry.get(sessionId)?.filePath ?? (await chatSession(sessionId))?.filePath;
          return file === undefined ? [] : readTranscriptTail(file, "").entries;
        };
        // main.ts has already removed the chat tokens from the environment.
        // oxlint-disable-next-line node/no-process-env -- the ob child process's environment
        const obEnv = process.env;
        const supervisorLog = {
          info: (msg: string) => Runtime.runFork(runtime)(Effect.logInfo(msg)),
          warn: (msg: string) => Runtime.runFork(runtime)(Effect.logWarning(msg)),
        };
        const dmMessenger = messenger;
        // Ends the session's process, when the runner runs one, once it has exited.
        const stopped = (sessionId: string) =>
          new Promise<void>((resolve) => {
            if (runner.state(sessionId) === null) return resolve();
            const off = runner.subscribe((e) => {
              if (e.type !== "exited" || e.sessionId !== sessionId) return;
              off();
              resolve();
            });
            runner.stop(sessionId);
          });
        const agentDir = join(launch.stateDir, "supervisor", "agent");
        // Whether Claude Code is signed out on this machine, which the owner hears of in a direct
        // message (SV-R78). A session that missed a message gets the supervisor's word once it
        // works again; a supervisor agent's thread as the owner's next message there.
        const signIn = new SignIn({
          db: supervisorDb,
          machine,
          postDm: (text) => dmMessenger.postDm(text),
          // A process started while signed out may keep failing, so the session starts afresh.
          resend: async (sessionId, text, stopTurn) => {
            if (!stopTurn && runner.state(sessionId)?.phase === "turn") return;
            await stopped(sessionId);
            return supervisorDb.agentRootOf(sessionId) === null
              ? runner.send(sessionId, text, "supervisor")
              : runner.send(sessionId, text, "chat", { dir: agentDir, converse: SUPERVISOR_AGENT });
          },
          probe: () =>
            probeSignIn({
              claudeCommand: () => runner.claudeCommand(),
              cwd: join(launch.stateDir, "supervisor"),
              env: sessionEnv(obEnv, desktopEnv()),
            }),
          log: supervisorLog.warn,
        });
        signIn.start();
        cleanups.push(() => signIn.stop());
        // The writer: one-shot claude calls in <state dir>/supervisor, never through the runner.
        const ai = new Ai({
          claudeCommand: () => runner.claudeCommand(),
          cwd: join(launch.stateDir, "supervisor"),
          env: sessionEnv(obEnv, desktopEnv()),
          log: supervisorLog.warn,
          signIn,
        });
        // The owner's questions and decisions reach a session as the supervisor's message,
        // resuming it when no process runs it, as a typed message would.
        const supervisorMessenger = {
          postDm: dmMessenger.postDm.bind(dmMessenger),
          post: dmMessenger.post.bind(dmMessenger),
          delete: dmMessenger.delete.bind(dmMessenger),
          ownerDm: dmMessenger.ownerDm.bind(dmMessenger),
          setThreadStatus: dmMessenger.setThreadStatus.bind(dmMessenger),
          update: dmMessenger.update.bind(dmMessenger),
          markReceived: dmMessenger.markReceived.bind(dmMessenger),
          dmHistory: dmMessenger.dmHistory.bind(dmMessenger),
          replies: dmMessenger.replies.bind(dmMessenger),
        };
        // Every supervisor message reaches its session as a message between sessions (SV-R66).
        const peers = (sessionId: string, text: string) =>
          sendToPeer(
            {
              // Claude Code keeps a file for each live session in its folder's sessions/.
              sessionsDir: join(homedir(), ".claude", "sessions"),
              claudeCommand: () => runner.claudeCommand(),
              cwd: join(launch.stateDir, "supervisor"),
              env: sessionEnv(obEnv, desktopEnv()),
            },
            sessionId,
            text,
          );
        // What the supervisor's messages need of the runner: the shared take-over step and an idle resume.
        const supervisorRunner = {
          state: (sessionId: string) => runner.state(sessionId),
          takeOverIdle: (sessionId: string) => runner.takeOverIdle(sessionId),
          resumeIdle: (sessionId: string, opened: () => void) =>
            runner.resumeIdle(sessionId, opened),
        };
        // The session's dive shows a supervisor message as the supervisor's, not the owner's.
        const supervisorDelivered = (sessionId: string, text: string) =>
          conversations.recordDelivery(sessionId, text, Date.now(), "supervisor");
        ownerThreads = new OwnerThreads({
          messenger: supervisorMessenger,
          db: supervisorDb,
          machine,
          log: supervisorLog.warn,
          // Each direct message thread outside a dive has its own supervisor agent session (GH-1099).
          agent: {
            name: SUPERVISOR_AGENT_NAME,
            newSessionId: () => crypto.randomUUID(),
            stop: (sessionId) => runner.stop(sessionId),
            send: async (sessionId, text, first) => {
              const dir = agentDir;
              mkdirSync(dir, { recursive: true });
              if (first)
                await runner.start({
                  dir,
                  sessionId,
                  firstMessage: text,
                  origin: "chat",
                  converse: SUPERVISOR_AGENT,
                });
              else await runner.send(sessionId, text, "chat", { dir, converse: SUPERVISOR_AGENT });
            },
          },
          runner: {
            ...supervisorRunner,
            send: (sessionId, text, origin) => runner.send(sessionId, text, origin),
            inTurn: (sessionId) => runner.state(sessionId)?.phase === "turn",
            takeOver: (sessionId) => runner.takeOver(sessionId),
            waitsFor: (sessionId) => runner.waitsFor(sessionId),
          },
          peers,
          delivered: supervisorDelivered,
          askTakeOver: (sessionId, thread, where) => router.askTakeOver(sessionId, thread, where),
          entries: transcriptEntries,
          settings: supervisorSettings,
          owners: launch.owners,
          // A reply under a session's open request answers it (GH-1017).
          requests: {
            open: (sessionId) => approvals.open(sessionId),
            typed: (sessionId, text, person) => approvals.typed(sessionId, text, person),
          },
          // Where an owner's message goes: a build's session or the supervisor agent (owner-replies design).
          route: (input) => ai.route(input),
          // The owner's words from the chat outside a dive: its dive shows them as the owner's.
          recordDelivery: (sessionId, text) =>
            conversations.recordDelivery(sessionId, text, Date.now(), "owner"),
          // Abandon under Session can't be got going: the ob the supervisor runs drops the build.
          abandon: async (dir, workId) => {
            const ob = obCommand(loadSupervisorSettings(launch.stateDir).settings);
            await runOb(ob, ["work", "abandon", workId], dir, obEnv);
          },
          // A session the owner asks for in a direct message starts as from New session.
          projects: () => toPublished(latestSettings).map((p) => ({ name: p.name, dir: p.dir })),
          startSession: async ({ dir, firstMessage }) => {
            const sessionId = crypto.randomUUID();
            // The supervisor wrote the first message, so a dive's recap labels it the supervisor's.
            conversations.recordDelivery(sessionId, firstMessage, Date.now(), "supervisor");
            await runner.start({ dir, sessionId, firstMessage, origin: "chat" });
            return { sessionId };
          },
          answerChanged: (key) => summaries.answerChanged(key),
        });
        {
          const owner = ownerThreads;
          // Checks go as messages between sessions (SV-R66); their answers are read from the end
          // of the session's transcript.
          const checks = new Checks({
            db: supervisorDb,
            runner: supervisorRunner,
            peers,
            delivered: supervisorDelivered,
            entries: transcriptEntries,
            log: supervisorLog.warn,
          });
          // The ob the supervisor runs, read again at each call so an edit to supervisor.yaml needs no restart.
          const supervisorOb = () => obCommand(loadSupervisorSettings(launch.stateDir).settings);
          const reports = new Reports({
            messenger,
            // Each reply under a build's root mentions the owner, so the chat notifies them (GH-961).
            owner: () => launch.owners[0] ?? null,
            db: supervisorDb,
            writer: ai,
            settings: supervisorSettings,
            log: supervisorLog.warn,
            lastReply: (sessionId) => checks.lastReply(sessionId),
            obCommand: supervisorOb,
            machine,
            // The manual-dive blocker is the one edit the supervisor makes to a work record (SV-R40).
            records: {
              block: async (w) =>
                void (await runOb(supervisorOb(), ["work", "block", w.id], w.projectDir, obEnv)),
              unblock: async (w) =>
                void (await runOb(supervisorOb(), ["work", "unblock", w.id], w.projectDir, obEnv)),
            },
          });
          buildThreadOf = (sessionId) =>
            Promise.resolve(supervisorSettings().enabled ? reports.buildThreadOf(sessionId) : null);
          summaries.activity = (workKey) => reports.activity(workKey);
          summaries.action = (at, index) => reports.actionView(at, index);
          summaries.overview = () => reports.overview();
          projectOverview = (projectDir) => reports.projectOverview(projectDir);
          summaries.answerChanged = (key) => reports.answerChanged(key);
          // The supervisor agents' tools act through the paths above, in each agent's thread (GH-1099).
          agentTools = {
            rootOf: (sessionId) => supervisorDb.agentRootOf(sessionId),
            deps: {
              owner,
              projects: () =>
                toPublished(latestSettings).map((p) => ({ name: p.name, dir: p.dir })),
              card: (key) => reports.cardFor(key),
              updates: obUpdates({
                ob: supervisorOb,
                stateDir: launch.stateDir,
                env: obEnv,
                busy: () => runner.turnsOpen(),
              }),
              ...(chatLogin === undefined ? {} : { chatLogin }),
            },
          };
          // The project manager records the builds' decisions with a headless Claude Code call in
          // the project's folder, allowed only git, gh, ob, reading and writing (GH-1017).
          const projectManager = new ProjectManager({
            db: supervisorDb,
            entries: async (sessionId, after) => {
              const file =
                lastEntry.get(sessionId)?.filePath ?? (await chatSession(sessionId))?.filePath;
              // A uuid no transcript holds gives every entry the tail read reaches.
              return file === undefined ? [] : readTranscriptTail(file, after ?? "").entries;
            },
            run: async (projectDir, conversation) => {
              const dir = join(launch.stateDir, "supervisor", "project-manager");
              mkdirSync(dir, { recursive: true });
              const file = join(dir, `${conversation.work}-${Date.now()}.json`);
              writeFileSync(file, JSON.stringify(conversation, null, 2));
              const done = await spawnClaude(
                runner.claudeCommand(),
                [
                  "-p",
                  `Use the ob:z-project-manager skill with the Skill tool, on the conversation in ${file}.`,
                  "--allowedTools",
                  "Skill Read Write Edit Bash(git:*) Bash(gh:*) Bash(ob:*)",
                  // The decisions file goes next to the conversation file, outside the project.
                  "--add-dir",
                  dir,
                ],
                {
                  cwd: projectDir,
                  input: "",
                  timeoutMs: PROJECT_MANAGER_TIMEOUT_MS,
                  env: { ...sessionEnv(obEnv, desktopEnv()), ...ownerSessions(conversation) },
                },
              );
              if (done.code !== 0 || done.timedOut)
                throw new Error(
                  done.timedOut
                    ? "the call timed out"
                    : `claude exited ${String(done.code)}: ${done.stderr.slice(-500)}`,
                );
              const failure = runFailure(done.stdout);
              if (failure !== null) throw new Error(failure);
            },
            log: supervisorLog.warn,
          });
          const supervisor = new Supervisor({
            projectManager,
            collector: new SnapshotCollector({
              runSessions: () => runRecord.entries(),
              relaySessions: () => relaySessionIds(chatDb),
              sessions: (ids) =>
                run(
                  syncService
                    .track(ids)
                    .pipe(Effect.andThen(projectRepository.getChatSessions(ids))),
                ),
              projects: () => toPublished(latestSettings),
              live,
              ob: obCommands(supervisorOb, obEnv),
            }),
            db: supervisorDb,
            settings: supervisorSettings,
            log: supervisorLog,
            checks,
            reports: {
              // A build that stopped on a request gets its card right under its blockers reply.
              handle: (events, snapshot, notices) => {
                const before = waitsDespiteBackground;
                waitsDespiteBackground = waitingSessions(snapshot);
                for (const id of before.symmetricDifference(waitsDespiteBackground))
                  void status.changed(id).catch(report("updating a status line"));
                // Each project's work list in the web app reads the new snapshot, without waiting for the chat.
                void run(
                  Effect.forEach(latestSettings, (p) =>
                    eventBus.emit("sessionListChanged", { projectId: configuredProjectId(p.dir) }),
                  ),
                );
                return reports
                  .handle(events, snapshot, notices)
                  .finally(
                    () => void approvals.copyToBuilds().catch(report("copying requests to builds")),
                  );
              },
            },
            owner,
          });
          supervisor.start();
          stopSupervisor = () => supervisor.stop();
        }
        const onSessionChanged = (e: { projectId: string; sessionId: string }) => {
          dives.active(e.sessionId);
          void chatSession(e.sessionId)
            .then((found) => {
              const before = lastEntry.get(e.sessionId) ?? null;
              lastEntry.set(e.sessionId, found);
              if (backgroundChanged(before, found) || usageLimitChanged(before, found))
                void status.changed(e.sessionId).catch(report("updating a status line"));
              return mirror.sessionChanged(e.sessionId);
            })
            .catch(report("mirroring a session"));
        };
        yield* eventBus.on("sessionChanged", onSessionChanged);
        cleanups.push(() => {
          status.stop();
          Runtime.runFork(runtime)(eventBus.off("sessionChanged", onSessionChanged));
        });

        /** Each running turn's latest assistant text, by session. */
        const lastText = new Map<string, string>();
        cleanups.push(
          runner.subscribe((event) => {
            if (event.type === "request") {
              waiting.add(event.sessionId);
              openRequests.set(event.sessionId, event.request);
            }
            if (event.type === "request_closed" || event.type === "exited") {
              waiting.delete(event.sessionId);
              openRequests.delete(event.sessionId);
            }
            // A supervisor agent's init lists the agents Claude Code loaded; each assistant message's
            // text is kept, so the one a turn ends on is its final text.
            if (event.type === "message") {
              const m = event.message;
              if (m["type"] === "system" && m["subtype"] === "init" && Array.isArray(m["agents"]))
                void ownerThreads
                  ?.agentStarted(event.sessionId, m["agents"].map(String))
                  .catch(report("checking a supervisor agent's definition"));
              if (m["type"] === "assistant") {
                // A turn that failed on the sign-in says what the owner's direct message says (SV-R80).
                const signedOut = isSignedOutMessage(m);
                const text = assistantText(m);
                lastText.set(event.sessionId, signedOut ? signedOutReply(machine, text) : text);
                if (signedOut)
                  void signIn
                    .failed(event.sessionId, runner.state(event.sessionId)?.startedAt)
                    .catch(report("following the sign-in"));
                else if (workedCall(m))
                  void signIn.worked(event.sessionId).catch(report("following the sign-in"));
              }
              return;
            }
            // Not at the result message: for a queued message, the runner starts the next turn before it.
            if (event.type === "turn_ended") {
              void ownerThreads
                ?.agentTurnEnded(event.sessionId, lastText.get(event.sessionId) ?? "")
                .catch(report("ending a supervisor agent's turn"));
              lastText.delete(event.sessionId);
            }
            if (event.type === "exited") lastText.delete(event.sessionId);
            if (event.type === "turn_started") ownerThreads?.agentTurnStarted(event.sessionId);
            if (event.type === "message_taken") {
              if (event.queued) router.queuedTaken(event.sessionId);
              return;
            }
            // Recorded before anything else runs, so a kill right after still leaves the record.
            if (event.type === "turn_started") interruptions.turnStarted(event);
            if (event.type === "turn_ended") interruptions.turnEnded(event);
            if (event.type === "exited")
              void interruptions.exited(event).catch(report("posting an interruption notice"));
            if (event.type === "request")
              void approvals.requested(event).catch(report("posting a request"));
            if (event.type === "request_closed")
              void approvals.closed(event).catch(report("closing a request"));
            if (event.type === "turn_started") void router.turnStarted(event.sessionId);
            if (event.type === "turn_ended")
              void status.turnEnded(event.sessionId).catch(report("moving a status line"));
            else void status.changed(event.sessionId).catch(report("updating a status line"));
          }),
        );
        const poll = setInterval(() => {
          void listAgents(runner.claudeCommand()).then((listed) => {
            // A failing or garbled answer counts as no change.
            if (listed === null) return;
            const next = new Map<string, TerminalAgent>();
            for (const [sessionId, state] of listed) {
              if (runner.state(sessionId) === null) next.set(sessionId, state);
            }
            const changed = [...next.keys()]
              .filter((id) => !sameTerminal(terminal.get(id), next.get(id)))
              .concat([...terminal.keys()].filter((id) => !next.has(id)));
            terminal.clear();
            for (const [id, state] of next) terminal.set(id, state);
            for (const id of changed) {
              // A terminal opening, closing or changing state changes the session's status, so its lines say so.
              void status.changed(id).catch(() => {});
            }
            void interruptions
              .recheck(new Set(listed.keys()))
              .catch(report("checking a cut-off turn"));
          });
        }, AGENTS_POLL_MS);
        poll.unref();
        cleanups.push(() => clearInterval(poll));

        // At the first connect, before catch-up: what the last stop cut off (design §11.7).
        let swept: Promise<void> | undefined;
        const sweep = () =>
          (swept ??= dives
            .sweep()
            .catch(report("ending the dives the last run left open"))
            .then(() => listAgents(runner.claudeCommand()))
            // A failing `claude agents` counts every session as not running (design §10.1).
            // An earlier run's open take-over questions expire first, so their messages get one reply.
            .then(async (listed) => {
              await router.abandonTakeovers();
              await interruptions.sweep(new Set(listed?.keys()));
            })
            .catch((error: unknown) => {
              report("finding turns the last stop cut off")(error);
            }));
        let me: { botUserId: string; botHandle?: string } | undefined;
        const connecting = messenger;
        yield* Effect.tryPromise(() =>
          connecting.start({
            onConnected: () => {
              if (me !== undefined) chatStatus = { connected: true, ...me };
              // A line that said disconnected while the service was down shows the session's status again.
              void status.refreshAll().catch(() => {});
              drainOnce();
              // The owner's direct messages sent while the service was away get their answer.
              void ownerThreads?.reconnected().catch(report("catching up direct messages"));
              void chatLogin?.check().catch(report("checking the chat tool's sign-in"));
              // The dashboards and session channels an earlier build left go, once (quiet-slack design).
              void cleanUpLegacyChat({
                db: chatDb,
                messenger: connecting,
                log: (message) => report("cleaning up")(message),
              });
              // A thread whose session moved on while the service was away gets one catch-up message (design §11.3).
              void sweep()
                .then(() =>
                  catchUp.reconnected(async (row) => {
                    lastEntry.set(row.session_id, await chatSession(row.session_id));
                  }),
                )
                .catch(report("catching threads up"));
            },
            onDisconnected: () => {
              chatStatus = { connected: false };
            },
            onDirectMessage: (m) => handlers?.directMessage(m),
            onDiveClicked: (e) => handlers?.diveClicked(e),
            onLiveClosed: (e) => handlers?.liveClosed(e),
            onDmButtonClicked: (e) => handlers?.dmButtonClicked(e),
            onRequestAnswer: (e) => handlers?.answer(e),
            onTakeOverAnswered: (e) => handlers?.takeOver(e),
            onSettingsClicked: (e) => handlers?.settingsClicked(e),
            onSettingsSaved: (e) => handlers?.settingsSaved(e),
            // Before the handlers exist, the service is still starting.
            onStatusAsked: (e) =>
              handlers?.statusAsked(e) ?? {
                note: "The command center is still starting. Try `/ob-status` again in a moment.",
              },
            onActivityClicked: (e) => handlers?.activityClicked(e),
            onActionClicked: (e) => handlers?.actionClicked(e),
            onActionReplied: (e) => handlers?.actionReplied(e),
          }),
        ).pipe(
          Effect.tap((who) => {
            // The chat reports the connection before `start` resolves with the bot's id.
            me = who;
            chatStatus = { connected: true, ...who };
            return Effect.logInfo("[ChatBridge] connected to the chat");
          }),
          Effect.catchAll((error) =>
            Effect.logError(`[ChatBridge] the chat did not start: ${String(error.error)}`),
          ),
        );
        // A messenger that reports no connection event (the fake) has started once start resolves.
        if (deps.messenger !== undefined) yield* Effect.promise(sweep);
      });

    const stop = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (const cleanup of cleanups.splice(0)) cleanup();
        const m = messenger;
        const lines = statusLine;
        messenger = undefined;
        chatStatus = { connected: false };
        statusLine = undefined;
        // Each thread says disconnected before the connection goes; the launcher says it again after a crash.
        if (lines !== undefined) yield* Effect.promise(() => lines.disconnectAll());
        if (m !== undefined) yield* Effect.promise(() => m.stop()).pipe(Effect.ignore);
      });

    const settingsChanged = (projects: readonly ProjectSetting[]): Effect.Effect<void> =>
      Effect.sync(() => {
        latestSettings = projects;
      });

    /** The state folder whose admin token `setup project` authenticates with, once the chat side started. */
    const adminStateDir = (): string | null =>
      launch === undefined || messenger === undefined ? null : launch.stateDir;

    return {
      start,
      stop,
      settingsChanged,
      adminStateDir,
      agentTools: (): AgentToolsHost | null => agentTools ?? null,
      projectOverview: (projectDir: string): ProjectOverview | null =>
        projectOverview?.(projectDir) ?? null,
      status: (): ChatStatus => chatStatus,
    };
  });

export type IChatBridge = Effect.Effect.Success<ReturnType<typeof make>>;

export class ChatBridge extends Context.Tag("ChatBridge")<ChatBridge, IChatBridge>() {
  static readonly layer = (launch: ChatLaunch | undefined, deps: { messenger?: Messenger } = {}) =>
    Layer.effect(this, make(launch, deps));
}
