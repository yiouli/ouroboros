// @vitest-environment jsdom
// Records a voiceover in the real editor, with its real recording bar, timeline and English texts, and pauses it by the
// buttons a person sees. The microphone, the recorder, the clock and the preview's video are stand-ins that behave as in Chrome.
import "@testing-library/jest-dom";
import { Blob as NodeBlob } from "node:buffer";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EditorDialogsProvider } from "@/contexts/EditorDialogsContext";
import { I18nProvider } from "@/contexts/I18nContext";
import type { AxcutDocument } from "@/lib/ai-edition/schema";
import { createEmptyDocument } from "@/lib/ai-edition/schema";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import { DEFAULT_SHORTCUTS, type ShortcutBinding } from "@/lib/shortcuts";

const START_SEC = 2;
const TOTAL_SEC = 20;

const stage = vi.hoisted(() => ({ video: null as unknown as FakeVideo }));

vi.mock("@/contexts/ShortcutsContext", async () => {
	const { DEFAULT_SHORTCUTS } = await import("@/lib/shortcuts");
	return {
		useShortcuts: () => ({ shortcuts: DEFAULT_SHORTCUTS, isMac: false, isConfigOpen: false, openConfig: vi.fn(), closeConfig: vi.fn(), setShortcuts: vi.fn(), persistShortcuts: () => Promise.resolve(true) }),
	};
});
vi.mock("@/native/useNativePlaybackSync", () => ({ useNativePlaybackSync: vi.fn() }));
vi.mock("@/hooks/useAudioPeaks", () => ({ useAudioPeaks: () => null }));

// The preview plays the video and follows the editor's seeks.
vi.mock("@/components/ai-edition/Preview", async () => {
	const { createElement, useEffect } = await import("react");
	return {
		Preview: ({ onVideoElement, onTimeChange, seekTarget }: { onVideoElement: (e: HTMLVideoElement | null) => void; onTimeChange: (sec: number) => void; seekTarget: { timeSec: number } | null }) => {
			useEffect(() => {
				stage.video.onTime = onTimeChange;
			}, [onTimeChange]);
			useEffect(() => {
				if (seekTarget) stage.video.at = seekTarget.timeSec;
			}, [seekTarget]);
			useEffect(() => {
				onVideoElement(stage.video.element);
				return () => onVideoElement(null);
			}, [onVideoElement]);
			return createElement("div", null);
		},
	};
});

import { NewEditorShell } from "@/components/ai-edition/NewEditorShell";

/** A video element that plays by the fake clock, and pauses, rejects and waits as Chrome's does. */
class FakeVideo {
	element = document.createElement("video");
	at = START_SEC;
	paused = true;
	onTime: (sec: number) => void = () => undefined;
	refuseNext = false;
	holdNext = false;
	private pending: { resolve: () => void; reject: (e: Error) => void } | null = null;
	constructor() {
		const read = (name: string, get: () => unknown, set?: (v: never) => void) => Object.defineProperty(this.element, name, { configurable: true, get, set });
		read("paused", () => this.paused);
		read("ended", () => this.at >= TOTAL_SEC);
		read("duration", () => TOTAL_SEC);
		read("readyState", () => 4);
		read("currentTime", () => this.at, (v: number) => { this.at = v; });
		this.element.play = () => this.play();
		this.element.pause = () => this.pause();
		setInterval(() => {
			if (this.paused || this.pending) return;
			this.at = Math.min(TOTAL_SEC, this.at + 0.05);
			this.onTime(this.at);
			if (this.at >= TOTAL_SEC) {
				this.pause();
				this.element.dispatchEvent(new Event("ended"));
			}
		}, 50);
	}
	private play() {
		if (this.refuseNext) {
			this.refuseNext = false;
			return Promise.reject(new DOMException("play() was refused", "NotAllowedError"));
		}
		if (this.paused) {
			this.paused = false;
			this.element.dispatchEvent(new Event("play"));
		}
		if (!this.holdNext) return Promise.resolve();
		this.holdNext = false;
		return new Promise<void>((resolve, reject) => { this.pending = { resolve, reject }; });
	}
	private pause() {
		if (this.paused) return;
		this.paused = true;
		this.pending?.reject(new DOMException("play() was interrupted by pause()", "AbortError"));
		this.pending = null;
		this.element.dispatchEvent(new Event("pause"));
	}
	/** The held play() begins. */
	release() {
		this.pending?.resolve();
		this.pending = null;
	}
}

/** A microphone's stream; a take's sound is written as the moments, in ms, at which it was heard. */
class FakeTrack extends EventTarget {
	kind = "audio";
	enabled = true;
	readyState = "live";
	stop = () => { this.readyState = "ended"; };
	getSettings = () => ({});
	clone = () => new FakeTrack();
}
const mic = { tracks: [] as FakeTrack[] };
function openMic() {
	const track = new FakeTrack();
	mic.tracks.push(track);
	return { active: true, getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [], clone: openMic, addEventListener: () => undefined, removeEventListener: () => undefined };
}

const STEP = 50;
class FakeRecorder extends EventTarget {
	static all: FakeRecorder[] = [];
	static isTypeSupported = () => true;
	state: "inactive" | "recording" | "paused" = "inactive";
	mimeType = "audio/webm";
	/** Every step written to the file: a moment, or -1 for silence from a muted microphone. */
	heard: number[] = [];
	private unsent: number[] = [];
	private timers: ReturnType<typeof setInterval>[] = [];
	ondataavailable: ((e: Event) => void) | null = null;
	onstart: ((e: Event) => void) | null = null;
	onpause: ((e: Event) => void) | null = null;
	onresume: ((e: Event) => void) | null = null;
	onstop: ((e: Event) => void) | null = null;
	onerror: ((e: Event) => void) | null = null;
	constructor(readonly stream: ReturnType<typeof openMic>) {
		super();
		FakeRecorder.all.push(this);
	}
	private emit(type: "dataavailable" | "start" | "pause" | "resume" | "stop", more = {}) {
		const event = Object.assign(new Event(type), more);
		this[`on${type}`]?.(event);
		this.dispatchEvent(event);
	}
	private flush() {
		const data = new Blob(this.unsent.map((ms) => `${ms} `), { type: this.mimeType });
		this.unsent = [];
		this.emit("dataavailable", { data });
	}
	private need(ok: boolean, what: string) {
		if (!ok) throw new DOMException(`Failed to execute '${what}' on 'MediaRecorder': the state is '${this.state}'`, "InvalidStateError");
	}
	start(slice?: number) {
		this.need(this.state === "inactive", "start");
		this.state = "recording";
		this.timers.push(setInterval(() => {
			if (this.state !== "recording") return;
			const now = this.stream.getTracks()[0].enabled ? performance.now() : -1;
			this.heard.push(now);
			this.unsent.push(now);
		}, STEP));
		if (slice) this.timers.push(setInterval(() => { if (this.state === "recording") this.flush(); }, slice));
		setTimeout(() => this.emit("start"));
	}
	pause() {
		this.need(this.state !== "inactive", "pause");
		if (this.state === "paused") return;
		this.state = "paused";
		setTimeout(() => this.emit("pause"));
	}
	resume() {
		this.need(this.state !== "inactive", "resume");
		if (this.state === "recording") return;
		this.state = "recording";
		setTimeout(() => this.emit("resume"));
	}
	requestData() {
		this.need(this.state !== "inactive", "requestData");
		setTimeout(() => this.flush());
	}
	stop() {
		if (this.state === "inactive") return;
		this.state = "inactive";
		for (const t of this.timers) clearInterval(t);
		setTimeout(() => {
			this.flush();
			this.emit("stop");
		});
	}
}

const saved: number[][] = [];
const save = vi.fn(async (data: ArrayBuffer) => {
	saved.push(new TextDecoder().decode(data).trim().split(/\s+/).filter(Boolean).map(Number));
	return { success: true, path: `/voice-${saved.length}.webm` };
});

function makeDocument(): AxcutDocument {
	const doc = createEmptyDocument({ projectId: "project_pause", title: "Pause" });
	doc.project.primaryAssetId = "screen";
	doc.assets = [{ id: "screen", kind: "video", label: "screen", originalPath: "/screen.mp4", durationSec: TOTAL_SEC, cameraTrack: null }];
	doc.timeline.clips = [{ id: "clip", assetId: "screen", sourceStartSec: 0, sourceEndSec: TOTAL_SEC, timelineStartSec: 0, timelineEndSec: TOTAL_SEC, wordRefs: [], origin: "system", reason: "" }];
	return doc;
}

const put = (document: AxcutDocument) => useProjectStore.setState({ document, revision: 2, dirty: true, lastSavedAt: new Date() });

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	save.mockClear();
	saved.length = 0;
	mic.tracks = [];
	FakeRecorder.all = [];
	stage.video = new FakeVideo();
	vi.stubGlobal("MediaRecorder", FakeRecorder);
	vi.stubGlobal("Blob", NodeBlob);
	vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
	Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => openMic(), enumerateDevices: async () => [], addEventListener: () => undefined, removeEventListener: () => undefined } });
	Element.prototype.scrollTo = () => undefined;
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1000, bottom: 100, width: 1000, height: 100, x: 0, y: 0, toJSON: () => ({}) });
	(window as unknown as { electronAPI: unknown }).electronAPI = {
		saveRecordedVoiceover: save,
		checkRecordingStorage: async () => ({ success: true }),
		onAiEditionChatEvent: () => () => undefined,
		sendAiEditionChatPrompt: () => undefined,
		setTitleBarOverlay: () => undefined,
		setHasUnsavedChanges: () => undefined,
		onRequestCloseConfirm: () => () => undefined,
		onRequestSaveBeforeClose: () => () => undefined,
		sendCloseConfirmResponse: () => undefined,
		findRecordingCamera: async () => null,
		preparePreviewAudioTrack: async () => null,
		isAppPackaged: () => false,
	};
	const document = makeDocument();
	useProjectStore.setState({
		projectId: document.project.id, document, revision: 1, status: "ready", error: null, sourceDurationSec: TOTAL_SEC, currentTimeSec: START_SEC, playing: false, dirty: false, lastSavedAt: new Date(),
		saveDocument: vi.fn(async (next: AxcutDocument) => { put(next); return true; }),
		addAudioAsset: vi.fn(async (path: string) => {
			const doc = useProjectStore.getState().document as AxcutDocument;
			const asset = { id: `voice${path}`, kind: "audio" as const, label: "voice", originalPath: path, durationSec: 0, cameraTrack: null };
			put({ ...doc, assets: [...doc.assets, asset] });
			return asset;
		}),
	});
});

afterEach(() => {
	cleanup();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	useProjectStore.getState().clear();
});

/** Lets time pass in small steps, so the screen follows as it does for a person. */
async function wait(ms: number) {
	for (let left = ms; left > 0; left -= 200) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(200, left)); });
}

// ── the buttons, as a person finds them ──────────────────────────
const nameOf = (b: HTMLElement) => (b.getAttribute("aria-label") || b.textContent?.trim() || b.title || "").trim();
const inPlayer = (b: HTMLElement) => b.closest('[role="toolbar"]') !== null;
/** The enabled button whose name matches; the player's own Play and Pause button comes last. */
function button(...names: RegExp[]): HTMLElement | undefined {
	const all = [...document.querySelectorAll<HTMLElement>('button, [role="button"], [role="switch"]')].filter((b) => !(b as HTMLButtonElement).disabled && b.getAttribute("aria-disabled") !== "true");
	for (const player of [false, true]) for (const name of names) {
		const found = all.find((b) => inPlayer(b) === player && name.test(nameOf(b)));
		if (found) return found;
	}
}
const STOP = [/^stop/i, /^finish/i, /^done/i, /^save/i];
const PAUSE = [/\bpause\b/i];
const RESUME = [/\b(resume|continue|unpause)\b/i, /^play\b/i, /\bpaused?\b/i, /^record\b/i];
async function click(what: string, names: RegExp[]) {
	const b = button(...names);
	if (!b) throw new Error(`there is no ${what} button; the buttons are: ${[...document.querySelectorAll<HTMLElement>("button")].filter((x) => x.closest('[role="group"]')).map(nameOf).join(", ")}`);
	await act(async () => { fireEvent.click(b); });
	await wait(100);
}
async function press(key: string | ShortcutBinding) {
	const b = typeof key === "string" ? { key } : key;
	await act(async () => { fireEvent.keyDown(document.body, { key: b.key, code: b.key === " " ? "Space" : undefined, ctrlKey: !!b.ctrl, shiftKey: !!b.shift, altKey: !!b.alt }); });
	await wait(100);
}

const recording = () => FakeRecorder.all.some((r) => r.state === "recording" && r.stream.getTracks()[0].enabled);
/** The player's own Pause button is there without the feature, and stops only the video. */
async function pause() {
	await click("Pause", PAUSE);
	expect(recording(), "the microphone still records after the Pause button").toBe(false);
}
const resume = () => click("Resume", RESUME);
const stop = () => click("Stop", STOP);

const heard = () => FakeRecorder.all.flatMap((r) => r.heard).filter((ms) => ms >= 0);
const heardSince = (ms: number) => heard().filter((x) => x > ms).length * STEP;
const tracks = () => useProjectStore.getState().document?.audioTracks ?? [];
const seconds = (steps: number[]) => (steps.length * STEP) / 1000;
/** The take is still open: it can be stopped and nothing of it was kept or thrown away. */
function expectOpen() {
	expect(button(...STOP), "the Stop button").toBeTruthy();
	expect(save).not.toHaveBeenCalled();
	expect(tracks()).toHaveLength(0);
}

async function record(sec: number) {
	render(<I18nProvider><TooltipProvider><EditorDialogsProvider><NewEditorShell /></EditorDialogsProvider></TooltipProvider></I18nProvider>);
	await wait(400);
	await press(DEFAULT_SHORTCUTS.addVoiceover);
	await click("Record voiceover", [/^record voiceover/i]);
	expect(FakeRecorder.all, "recording did not start").toHaveLength(1);
	await wait(sec * 1000);
}

describe("voiceover", () => {
	it("pause-control: pausing stops the microphone and keeps the take open", async () => {
		await record(3);
		await pause();
		const at = performance.now();
		await wait(5000);
		expect(heardSince(at), "ms recorded while paused").toBe(0);
		expectOpen();
	});

	it("resume-control: resuming records again", async () => {
		await record(3);
		await pause();
		await wait(5000);
		await resume();
		const at = performance.now();
		await wait(2000);
		expect(heardSince(at), "ms recorded after resuming").toBeGreaterThan(1500);
		expectOpen();
	});

	it("one-take: stopping after a pause saves one voiceover with what was said before and after it", async () => {
		await record(3);
		const paused = performance.now();
		await pause();
		await wait(5000);
		const resumed = performance.now();
		await resume();
		await wait(2000);
		await stop();
		await wait(1000);
		expect(saved, "saved files").toHaveLength(1);
		expect(tracks(), "voiceovers on the timeline").toHaveLength(1);
		expect(saved[0].filter((ms) => ms >= 0 && ms <= paused).length * STEP, "ms from before the pause").toBeGreaterThan(2500);
		expect(saved[0].filter((ms) => ms >= resumed).length * STEP, "ms from after the pause").toBeGreaterThan(1500);
	});

	it("paused-time-left-out: the voiceover is as long as what was recorded, after two pauses, and starts where it began", async () => {
		await record(3);
		await pause();
		await wait(5000);
		await resume();
		await wait(2000);
		await pause();
		await wait(4000);
		await resume();
		await wait(1000);
		await stop();
		await wait(1000);
		expect(tracks()).toHaveLength(1);
		const [track] = tracks();
		expect(Math.abs((track.endMs - track.startMs) / 1000 - 6), `the voiceover on the timeline lasts ${(track.endMs - track.startMs) / 1000} s after 6 s of recording`).toBeLessThan(1);
		expect(Math.abs(seconds(saved[0]) - 6), `the saved file lasts ${seconds(saved[0])} s after 6 s of recording`).toBeLessThan(1);
		expect(Math.abs(track.startMs / 1000 - START_SEC), `it starts at ${track.startMs / 1000} s`).toBeLessThan(0.2);
	});

	it("clock-stands: the time shown does not run while paused, and a long pause does not end the take", async () => {
		await record(3);
		await pause();
		await wait(400);
		const bar = () => (button(...STOP)?.closest('[role="group"]') ?? button(...STOP)?.parentElement)?.textContent?.match(/\d+(?:[.:]\d+)*/g)?.join(" ");
		const shown = bar();
		// The room left on the timeline is 18 s: a clock that ran on would end the take.
		await wait(30000);
		expectOpen();
		expect(bar(), "the numbers in the recording bar").toBe(shown);
	});

	it("video-follows: the video pauses with the microphone and both go on from the same picture", async () => {
		await record(3);
		await pause();
		expect(stage.video.paused, "the video is paused").toBe(true);
		const at = stage.video.at;
		await wait(5000);
		expect(stage.video.at).toBe(at);
		await resume();
		await wait(1000);
		expect(stage.video.paused, "the video is paused after resuming").toBe(false);
		expect(stage.video.at - at).toBeGreaterThan(0.7);
		expect(stage.video.at - at).toBeLessThan(1.5);
	});

	it.each([["the play key", () => press(DEFAULT_SHORTCUTS.playPause)], ["the frame keys", async () => { for (let i = 0; i < 40; i++) await press("ArrowRight"); }], ["the ruler", async () => {
		const ruler = document.querySelector<HTMLElement>("[class*=tlRulerRow]");
		if (!ruler) throw new Error("no ruler on the timeline");
		await act(async () => {
			fireEvent.pointerDown(ruler, { button: 0, clientX: 800 });
			fireEvent.pointerUp(window, { clientX: 800 });
		});
		await wait(200);
	}]])("same-picture: %s used in a pause does not put the voice beside another picture", async (_name, use) => {
		await record(3);
		await pause();
		const at = stage.video.at;
		await use();
		expect(!stage.video.paused && !recording(), "the video plays on without the microphone").toBe(false);
		if (recording()) return;
		await resume();
		expect(Math.abs(stage.video.at - at), `paused at ${at.toFixed(2)} s and resumed near ${stage.video.at.toFixed(2)} s`).toBeLessThan(0.5);
	});

	it("stop-while-paused: Stop in a pause saves what was recorded", async () => {
		await record(3);
		await pause();
		await wait(4000);
		await stop();
		await wait(1000);
		expect(saved).toHaveLength(1);
		expect(Math.abs(seconds(saved[0].filter((ms) => ms >= 0)) - 3)).toBeLessThan(0.6);
		expect(tracks()).toHaveLength(1);
		expect(mic.tracks.every((t) => t.readyState === "ended"), "the microphone is released").toBe(true);
	});

	it.each([["Cancel", () => click("Cancel", [/^(cancel|discard)/i])], ["Escape", () => press("Escape")]])("cancel-while-paused: %s in a pause throws the take away and frees the microphone", async (_name, cancel) => {
		await record(3);
		await pause();
		await cancel();
		// A design may ask first.
		if (mic.tracks.some((t) => t.readyState !== "ended")) await click("Discard", [/^(discard|yes|cancel|confirm|ok)/i]);
		await wait(1000);
		expect(save).not.toHaveBeenCalled();
		expect(tracks()).toHaveLength(0);
		expect(mic.tracks.every((t) => t.readyState === "ended"), "the microphone is released").toBe(true);
		expect(stage.video.paused, "the video is paused").toBe(true);
	});

	it("failed-resume: when the video refuses to play, the take stays paused and can be resumed again", async () => {
		await record(3);
		await pause();
		stage.video.refuseNext = true;
		await resume();
		const at = performance.now();
		await wait(2000);
		expect(heardSince(at), "ms recorded without the video").toBe(0);
		expectOpen();
		await resume();
		await wait(2000);
		expect(stage.video.paused).toBe(false);
		await stop();
		await wait(1000);
		expect(saved).toHaveLength(1);
		expect(Math.abs(seconds(saved[0]) - 5)).toBeLessThan(0.8);
		expect(tracks()).toHaveLength(1);
	});

	it("stop-while-resuming: Stop before the video runs again ends the take for good", async () => {
		await record(3);
		await pause();
		stage.video.holdNext = true;
		await resume();
		await stop();
		await act(async () => { stage.video.release(); });
		await wait(2000);
		expect(stage.video.paused, "the video is paused").toBe(true);
		expect(FakeRecorder.all.every((r) => r.state === "inactive"), "the recorder is off").toBe(true);
		expect(saved).toHaveLength(1);
		expect(tracks()).toHaveLength(1);
	});
});
