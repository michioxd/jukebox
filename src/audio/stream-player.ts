import type { LoopRegion } from "./loop.ts";
import { WavStream } from "./wav.ts";

const LOOKAHEAD = 1.25;
const LEAD = 0.04;
const START_BUFFER = 0.4;

type Cursor = { frame: number; jumps: number; armed: boolean };
type Slice = { cursor: Cursor; end: number; ready?: AudioBuffer };
type Scheduled = { cursor: Cursor; first: number; last: number; rate: number; node: AudioBufferSourceNode };

export class StreamPlayer {
    readonly duration: number;
    readonly loop?: LoopRegion;
    private readonly context: AudioContext;
    private readonly wav: WavStream;
    private readonly output: AudioNode;
    private readonly onState: (state: "buffering" | "playing" | "ended" | "error") => void;
    private readonly loopStart: number;
    private readonly loopEnd: number;
    private cursor: Cursor;
    private next: Cursor;
    private pending: Slice[] = [];
    private scheduled: Scheduled[] = [];
    private running = false;
    private rate = 1;
    private repeats = Infinity;
    private clock = 0;
    private timer?: number;
    private loopHead?: Promise<AudioBuffer>;
    private generation = 0;

    constructor(
        context: AudioContext,
        wav: WavStream,
        loop: LoopRegion,
        output: AudioNode,
        onState: StreamPlayer["onState"],
    ) {
        this.context = context;
        this.wav = wav;
        this.output = output;
        this.onState = onState;
        const { frames, sampleRate } = wav.format;
        this.duration = frames / sampleRate;
        this.loopStart = Math.round(loop.start * sampleRate);
        this.loopEnd = Math.min(frames, Math.round(loop.end * sampleRate));
        if (this.loopStart >= 0 && this.loopEnd > this.loopStart && loop.end <= this.duration + 1 / sampleRate) {
            this.loop = { start: this.loopStart / sampleRate, end: this.loopEnd / sampleRate };
        }
        this.cursor = this.next = { frame: 0, jumps: 0, armed: !!this.loop };
    }

    get position(): number {
        return this.positionAt(this.context.currentTime).frame / this.wav.format.sampleRate;
    }

    play(): void {
        if (this.running) return;
        this.running = true;
        this.pump();
    }

    pause(): void {
        this.running = false;
        this.reset(this.positionAt(this.context.currentTime), this.context.currentTime);
    }

    seek(position: number): void {
        const frame = Math.round(position * this.wav.format.sampleRate);
        this.reset({ frame, jumps: 0, armed: !!this.loop && frame < this.loopEnd }, this.context.currentTime);
        if (this.running) this.pump();
    }

    configure(rate: number, repeats: number): void {
        if (rate === this.rate && repeats === this.repeats) return;
        if (this.running) {
            // Keep the already-rendering prefix and replace the queued suffix at one clock position.
            const now = this.context.currentTime;
            const active = this.scheduled.find((slice) => slice.first <= now && slice.last > now);
            let frame = active?.cursor.frame ?? 0;
            let at = now;
            if (active) {
                const samplesPerSecond = active.rate * this.wav.format.sampleRate;
                frame += Math.ceil((Math.min(active.last, now + LEAD) - active.first) * samplesPerSecond - 1e-7);
                at = Math.min(active.last, active.first + (frame - active.cursor.frame) / samplesPerSecond);
            }
            this.reset(active ? { ...active.cursor, frame } : this.positionAt(now), at);
        }
        this.rate = rate;
        this.repeats = repeats;
        if (this.running) this.pump();
    }

    private positionAt(time: number): Cursor {
        const { frames, sampleRate } = this.wav.format;
        for (let i = this.scheduled.length - 1; i >= 0; i--) {
            const slice = this.scheduled[i];
            if (time < slice.first) continue;
            return {
                ...slice.cursor,
                frame: Math.min(
                    frames,
                    slice.cursor.frame +
                        Math.round((Math.min(time, slice.last) - slice.first) * slice.rate * sampleRate),
                ),
            };
        }
        return this.cursor;
    }

    private reset(cursor: Cursor, at: number): void {
        this.generation++;
        window.clearTimeout(this.timer);
        // Retain the short prefix during a live settings change, including its position mapping.
        const now = this.context.currentTime;
        this.scheduled = this.scheduled.filter((slice) => {
            if (slice.last <= now) return false;
            if (slice.last > at) {
                slice.node.stop(at);
                slice.last = at;
            }
            return slice.first < at && slice.last > now;
        });
        this.pending = [];
        this.cursor = this.next = cursor;
        this.clock = at;
    }

    private pump = (): void => {
        window.clearTimeout(this.timer);
        if (!this.running) return;
        const { frames, sampleRate } = this.wav.format;
        const now = this.context.currentTime;
        while (this.scheduled[0]?.last <= now) {
            const done = this.scheduled.shift()!;
            this.cursor = {
                ...done.cursor,
                frame: Math.min(
                    frames,
                    done.cursor.frame + Math.round((done.last - done.first) * done.rate * sampleRate),
                ),
            };
        }
        const generation = this.generation;
        let queuedUntil = Math.max(this.clock, now);
        for (const slice of this.pending) queuedUntil += (slice.end - slice.cursor.frame) / (sampleRate * this.rate);
        while (queuedUntil < now + LOOKAHEAD && this.pending.length < 32) {
            let cursor = this.next;
            if (cursor.armed && cursor.frame === this.loopEnd && cursor.jumps < this.repeats) {
                cursor = { frame: this.loopStart, jumps: cursor.jumps + 1, armed: true };
            }
            if (cursor.frame >= frames) break;
            const start = this.wav.blockStart(cursor.frame);
            const buffer =
                this.loopHead && start === this.wav.blockStart(this.loopStart)
                    ? this.loopHead
                    : this.wav.readBlock(start);
            let end = Math.min(frames, start + this.wav.blockFrames);
            if (cursor.armed && cursor.frame < this.loopEnd && cursor.jumps < this.repeats)
                end = Math.min(end, this.loopEnd);
            const slice: Slice = { cursor, end };
            this.pending.push(slice);
            queuedUntil += (end - cursor.frame) / (sampleRate * this.rate);
            this.next = { ...cursor, frame: end };
            void buffer.then(
                (ready) => {
                    if (this.generation !== generation) return;
                    slice.ready = ready;
                    this.pump();
                },
                () => {
                    if (this.generation !== generation) return;
                    this.running = false;
                    this.onState("error");
                },
            );
        }
        if (this.clock <= now && this.pending.length) {
            let available = 0;
            let blocks = 0;
            for (const slice of this.pending) {
                if (!slice.ready) break;
                available += (slice.end - slice.cursor.frame) / (sampleRate * this.rate);
                blocks++;
                if (available >= START_BUFFER) break;
            }
            if (available < START_BUFFER && blocks < this.pending.length) {
                this.onState("buffering");
                return;
            }
        }
        while (this.pending[0]?.ready && this.clock < now + LOOKAHEAD) {
            const { cursor, end, ready } = this.pending.shift()!;
            const node = this.context.createBufferSource();
            node.buffer = ready!;
            node.playbackRate.value = this.rate;
            node.connect(this.output);
            const first = this.clock > now ? this.clock : now + LEAD;
            const duration = (end - cursor.frame) / sampleRate;
            const last = first + duration / this.rate;
            node.start(first, (cursor.frame - this.wav.blockStart(cursor.frame)) / sampleRate, duration);
            this.clock = last;
            this.scheduled.push({ cursor, first, last, rate: this.rate, node });
        }
        if (this.scheduled.length) {
            if (this.loop && !this.loopHead && this.next.armed && this.next.jumps < this.repeats) {
                this.loopHead = this.wav.readBlock(this.wav.blockStart(this.loopStart));
                void this.loopHead.catch(() => {
                    this.loopHead = undefined;
                });
            }
            this.timer = window.setTimeout(this.pump, 45);
            this.onState("playing");
        } else if (this.pending.length) {
            this.onState("buffering");
        } else {
            this.running = false;
            this.onState("ended");
        }
    };
}
