import { LOOP_COUNTS } from "./loop.ts";
import type { LoopRegion } from "./loop.ts";
import { isPlaybackSpeed, loadPlaybackSettings, storePlaybackSettings } from "../helper/playback-settings.ts";
import type { PlaybackSettings } from "../helper/playback-settings.ts";
import { StreamPlayer } from "./stream-player.ts";
import { WavStream } from "./wav.ts";
import type { StretchNode } from "signalsmith-stretch";

export type AudioState = "idle" | "loading" | "buffering" | "playing" | "paused" | "ended" | "error";
type Media = HTMLAudioElement & { webkitPreservesPitch?: boolean };

type StreamSession = {
    request: AbortController;
    player?: StreamPlayer;
    input?: GainNode;
    dry?: GainNode;
    wet?: GainNode;
    pitch?: StretchNode;
    loadingPitch?: boolean;
    pitchUnavailable?: boolean;
    channels?: number;
};

const PLAYBACK_ERROR = "Could not play audio. Check your connection or try another track.";

export class AudioEngine extends EventTarget {
    private media?: Media;
    private stream?: StreamSession;
    private context?: AudioContext;
    private output?: GainNode;
    private urls: readonly string[] = [];
    private candidate = 0;
    private disposed = false;
    private wantsPlayback = false;
    private shared = false;
    private playRevision = 0;
    private currentState: AudioState = "idle";
    private message = "";
    private requestedLoop?: LoopRegion;
    private region?: LoopRegion;
    private offset = 0;
    private jumpsUsed = 0;
    private loopArmed = false;
    private loopTimer?: number;
    private settings = loadPlaybackSettings();

    get state(): AudioState {
        return this.currentState;
    }
    get error(): string {
        return this.message;
    }
    get position(): number {
        return this.stream?.player?.position ?? (this.duration && this.media ? this.media.currentTime : this.offset);
    }
    get duration(): number {
        if (this.stream?.player) return this.stream.player.duration;
        const duration = this.media?.duration;
        return duration !== undefined && Number.isFinite(duration) ? duration : 0;
    }
    get loop(): LoopRegion | undefined {
        return this.region;
    }
    get loopCount(): number {
        return this.settings.loopCount;
    }
    get volume(): number {
        return this.settings.volume;
    }
    get muted(): boolean {
        return this.settings.muted;
    }
    get speed(): number {
        return this.settings.speed;
    }
    get preservePitch(): boolean {
        return this.settings.preservePitch;
    }
    get canPreservePitch(): boolean {
        if (this.stream) return !this.stream.pitchUnavailable && !!this.context?.audioWorklet;
        if (typeof HTMLMediaElement === "undefined") return false;
        const media = HTMLMediaElement.prototype;
        return "preservesPitch" in media || "webkitPreservesPitch" in media;
    }

    load(urls: readonly string[], loop?: LoopRegion, mode: "play" | "shared" | "restore" = "play", position = 0): void {
        if (this.disposed) return;
        this.releaseTrack();
        this.urls = urls;
        this.candidate = 0;
        this.wantsPlayback = mode !== "restore";
        this.shared = mode === "shared";
        this.requestedLoop = loop;
        this.region = undefined;
        this.loopArmed = false;
        this.offset = position;
        this.jumpsUsed = 0;
        this.message = "";
        this.openTrack();
    }

    play(): void {
        if (this.stream) {
            if (this.wantsPlayback) return;
            if (this.duration && this.position >= this.duration) this.seek(0);
            this.wantsPlayback = true;
            this.shared = false;
            this.message = "";
            this.updateState(this.duration ? "buffering" : "loading");
            this.startStream(this.stream);
            return;
        }
        const media = this.media;
        if (!media || this.wantsPlayback) return;
        if (media.ended || (this.duration > 0 && this.position >= this.duration)) this.seek(0);
        this.shared = false;
        this.message = "";
        this.wantsPlayback = true;
        this.startMedia(media);
        this.updateState(this.duration ? "buffering" : "loading");
    }

    pause(): void {
        if (!this.wantsPlayback) return;
        this.wantsPlayback = false;
        this.shared = false;
        this.playRevision++;
        this.clearLoopTimer();
        this.stream?.player?.pause();
        this.media?.pause();
        this.updateState("paused");
    }

    seek(position: number): void {
        const duration = this.duration;
        if (!duration || !Number.isFinite(position)) return;
        const target = Math.max(0, Math.min(position, duration));
        this.jumpsUsed = 0;
        if (target === duration) this.pause();
        if (this.stream?.player) this.stream.player.seek(target);
        else this.moveTo(target);
        if (this.state === "ended") this.updateState("paused");
        else this.notify();
    }

    setPlaybackSettings({ speed, preservePitch }: Pick<PlaybackSettings, "speed" | "preservePitch">): void {
        if (this.disposed || !isPlaybackSpeed(speed) || (this.speed === speed && this.preservePitch === preservePitch))
            return;
        this.settings.speed = speed;
        this.settings.preservePitch = preservePitch;
        storePlaybackSettings(this.settings);
        if (this.media) this.updateRate(this.media);
        this.stream?.player?.configure(this.speed, this.loopCount);
        if (this.stream) this.updatePitch(this.stream);
        this.checkLoop();
        this.notify();
    }

    setLoopCount(count: number): void {
        if (this.disposed || count === this.loopCount || !LOOP_COUNTS.includes(count)) return;
        this.settings.loopCount = count;
        storePlaybackSettings(this.settings);
        this.stream?.player?.configure(this.speed, count);
        this.checkLoop();
        this.notify();
    }

    setVolume(value: number): void {
        if (this.disposed || !Number.isFinite(value)) return;
        const volume = Math.max(0, Math.min(value, 1));
        if (volume === this.volume) return;
        this.settings.volume = volume;
        storePlaybackSettings(this.settings);
        if (this.media) this.media.volume = volume;
        if (this.output) this.output.gain.value = this.muted ? 0 : volume;
        this.notify();
    }

    toggleMute(): void {
        if (this.disposed) return;
        this.settings.muted = !this.muted;
        storePlaybackSettings(this.settings);
        if (this.media) this.media.muted = this.muted;
        if (this.output) this.output.gain.value = this.muted ? 0 : this.volume;
        this.notify();
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.releaseTrack();
        void this.context?.close();
        this.urls = [];
        this.requestedLoop = undefined;
        this.region = undefined;
        this.offset = 0;
        this.message = "";
        this.updateState("idle");
    }

    private openTrack(): void {
        const url = this.urls[this.candidate];
        const loop = this.requestedLoop;
        if (!url || !loop || typeof AudioContext !== "function") {
            this.openMedia();
            return;
        }
        if (!this.context) {
            this.context = new AudioContext();
            this.output = this.context.createGain();
            this.output.gain.value = this.muted ? 0 : this.volume;
            this.output.connect(this.context.destination);
        }
        const context = this.context;
        const stream: StreamSession = { request: new AbortController() };
        this.stream = stream;
        this.updateState("loading");
        if (this.wantsPlayback) this.startStream(stream);
        void WavStream.open(url, context, stream.request.signal).then(
            (wav) => {
                if (this.stream !== stream) return;
                const input = context.createGain();
                const dry = context.createGain();
                input.connect(dry).connect(this.output!);
                stream.input = input;
                stream.dry = dry;
                stream.channels = wav.format.channels;
                const player = new StreamPlayer(context, wav, loop, input, (state) => {
                    if (this.stream !== stream || !this.wantsPlayback) return;
                    if (state === "error") {
                        this.fallbackToMedia();
                        return;
                    }
                    if (state === "playing") this.shared = false;
                    if (state === "ended") {
                        this.wantsPlayback = false;
                        this.updateState("ended");
                        if (this.stream === stream && this.state === "ended") this.dispatchEvent(new Event("ended"));
                    } else if (this.state !== state) {
                        this.updateState(state);
                    }
                });
                stream.player = player;
                this.region = player.loop;
                player.seek(Math.min(this.offset, player.duration));
                player.configure(this.speed, this.loopCount);
                this.updatePitch(stream);
                if (!this.wantsPlayback) this.updateState("paused");
                else if (context.state === "running") player.play();
            },
            () => {
                if (this.stream === stream) this.fallbackToMedia();
            },
        );
    }

    private startStream(stream: StreamSession): void {
        const context = this.context!;
        if (context.state === "running") {
            stream.player?.play();
            return;
        }
        const revision = ++this.playRevision;
        const blocked = () => {
            if (this.stream !== stream || this.playRevision !== revision || context.state === "running") return;
            const shared = this.shared;
            this.wantsPlayback = false;
            this.shared = false;
            if (!shared) this.message = "Playback was blocked. Select Play to allow audio.";
            this.updateState("paused");
            if (shared) this.dispatchEvent(new Event("autoplayblocked"));
        };
        const timer = window.setTimeout(blocked, 250);
        void context.resume().then(
            () => {
                window.clearTimeout(timer);
                if (this.stream === stream && this.playRevision === revision && this.wantsPlayback)
                    stream.player?.play();
            },
            () => {
                window.clearTimeout(timer);
                blocked();
            },
        );
    }

    private updatePitch(stream: StreamSession): void {
        const { input, dry, pitch, wet, channels } = stream;
        if (!input || !dry || !channels || !this.canPreservePitch) return;
        const enabled = this.preservePitch && this.speed !== 1;
        const context = this.context!;
        if (pitch && wet) {
            void pitch.start({ active: true, semitones: -12 * Math.log2(this.speed) });
            dry.gain.setTargetAtTime(enabled ? 0 : 1, context.currentTime, 0.008);
            wet.gain.setTargetAtTime(enabled ? 1 : 0, context.currentTime, 0.008);
        } else if (enabled && !stream.loadingPitch) {
            stream.loadingPitch = true;
            void import("./pitch.ts")
                .then(({ createPitchProcessor }) => createPitchProcessor(context, channels))
                .then(
                    (node) => {
                        if (this.stream !== stream) {
                            node.port.close();
                            return;
                        }
                        stream.pitch = node;
                        stream.wet = context.createGain();
                        stream.wet.gain.value = 0;
                        input.connect(node).connect(stream.wet).connect(this.output!);
                        this.updatePitch(stream);
                    },
                    () => {
                        if (this.stream !== stream) return;
                        stream.pitchUnavailable = true;
                        this.notify();
                    },
                );
        }
    }

    private fallbackToMedia(): void {
        this.offset = this.position;
        this.releaseTrack();
        this.region = undefined;
        this.openMedia();
    }

    private openMedia(): void {
        const url = this.urls[this.candidate];
        if (!url) {
            this.fail(PLAYBACK_ERROR);
            return;
        }
        const media = new Audio();
        this.media = media;
        // The browser fetches metadata first when paused and buffers progressively on play.
        media.preload = "metadata";
        media.volume = this.volume;
        media.muted = this.muted;
        this.updateRate(media);

        media.onloadedmetadata = () => {
            if (this.media !== media) return;
            const { requestedLoop, duration } = this;
            // Some media engines round WAV duration to microseconds.
            const end = Math.min(requestedLoop?.end ?? 0, duration);
            this.region =
                requestedLoop &&
                requestedLoop.start >= 0 &&
                end > requestedLoop.start &&
                requestedLoop.end - duration <= 1e-6
                    ? { start: requestedLoop.start, end }
                    : undefined;
            this.moveTo(Math.min(this.offset, duration));
            if (!this.wantsPlayback) this.updateState("paused");
            else this.notify();
        };
        media.onplaying = () => {
            if (this.media !== media || !this.wantsPlayback || media.paused) return;
            this.shared = false;
            this.updateState("playing");
            this.checkLoop();
        };
        media.onwaiting = () => {
            if (this.media !== media || !this.wantsPlayback || media.paused) return;
            this.clearLoopTimer();
            if (this.duration) this.updateState("buffering");
        };
        media.ontimeupdate = () => {
            if (this.media === media) this.checkLoop();
        };
        media.onseeked = () => {
            if (this.media !== media || !this.wantsPlayback || media.paused || media.readyState < 3) return;
            this.updateState("playing");
            this.checkLoop();
        };
        media.onended = () => {
            if (this.media !== media || !this.wantsPlayback || !media.ended) return;
            if (this.repeatIfDue(media)) {
                if (media.paused) this.startMedia(media);
                return;
            }
            this.wantsPlayback = false;
            this.clearLoopTimer();
            this.updateState("ended");
            if (this.media === media && this.state === "ended") this.dispatchEvent(new Event("ended"));
        };
        media.onerror = () => {
            if (this.media === media) this.tryNextMedia();
        };
        media.src = url;
        this.updateState("loading");
        if (this.wantsPlayback) this.startMedia(media);
    }

    private startMedia(media: Media): void {
        const revision = ++this.playRevision;
        // Old browsers can return undefined; their playing and error events still drive state.
        void media.play()?.catch((error: unknown) => {
            if (this.media !== media || revision !== this.playRevision) return;
            if (error instanceof DOMException && error.name === "NotAllowedError") {
                const shared = this.shared;
                this.wantsPlayback = false;
                this.shared = false;
                if (!shared) this.message = "Playback was blocked. Select Play to allow audio.";
                this.updateState("paused");
                if (shared) this.dispatchEvent(new Event("autoplayblocked"));
            } else {
                this.tryNextMedia();
            }
        });
    }

    private tryNextMedia(): void {
        if (++this.candidate >= this.urls.length) {
            this.fail(PLAYBACK_ERROR);
            return;
        }
        this.offset = this.position;
        this.releaseTrack();
        this.region = undefined;
        this.openTrack();
    }

    private updateRate(media: Media): void {
        if ("preservesPitch" in HTMLMediaElement.prototype) media.preservesPitch = this.preservePitch;
        else if ("webkitPreservesPitch" in media) media.webkitPreservesPitch = this.preservePitch;
        media.defaultPlaybackRate = media.playbackRate = this.speed;
    }

    private moveTo(position: number): void {
        const media = this.media!;
        this.loopArmed = Boolean(this.region && position < this.region.end);
        if (media.currentTime !== position) media.currentTime = position;
        this.checkLoop();
    }

    private checkLoop = (): void => {
        this.clearLoopTimer();
        const media = this.media;
        const loop = this.region;
        if (
            !media ||
            !loop ||
            !this.wantsPlayback ||
            media.paused ||
            media.seeking ||
            !this.loopArmed ||
            this.jumpsUsed >= this.loopCount
        )
            return;
        // timeupdate is coarse; use the media clock and a one-shot timer near the boundary.
        if (!this.repeatIfDue(media) && media.readyState >= 3) {
            const remaining = (loop.end - media.currentTime) / media.playbackRate;
            this.loopTimer = window.setTimeout(this.checkLoop, Math.max(10, Math.min(remaining * 1000, 1000)));
        }
    };

    private repeatIfDue(media: Media): boolean {
        const loop = this.region;
        if (!loop || !this.loopArmed || this.jumpsUsed >= this.loopCount || media.currentTime < loop.end) return false;
        this.jumpsUsed++;
        this.moveTo(loop.start);
        return true;
    }

    private clearLoopTimer(): void {
        if (this.loopTimer === undefined) return;
        window.clearTimeout(this.loopTimer);
        this.loopTimer = undefined;
    }

    private releaseTrack(): void {
        const stream = this.stream;
        this.stream = undefined;
        if (stream) {
            stream.request.abort();
            stream.player?.pause();
            stream.input?.disconnect();
            stream.dry?.disconnect();
            stream.pitch?.disconnect();
            stream.pitch?.port.close();
            stream.wet?.disconnect();
        }
        this.clearLoopTimer();
        this.playRevision++;
        const media = this.media;
        this.media = undefined;
        if (media) {
            media.pause();
            media.removeAttribute("src");
            media.load();
        }
    }

    private notify(): void {
        this.dispatchEvent(new Event("change"));
    }

    private updateState(state: AudioState): void {
        this.currentState = state;
        this.notify();
    }

    private fail(message: string): void {
        this.offset = this.position;
        this.wantsPlayback = false;
        this.releaseTrack();
        this.message = message;
        this.updateState("error");
    }
}
