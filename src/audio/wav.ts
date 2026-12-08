const HEADER_BYTES = 4096;
const RANGE_BYTES = 384_000;
const RECENT_BLOCKS = 4;
const LOOP_CACHE_BYTES = 64 * 1024 * 1024;

async function readRange(url: string, start: number, length: number, signal: AbortSignal): Promise<DataView> {
    const response = await fetch(url, { signal, headers: { Range: `bytes=${start}-${start + length - 1}` } });
    if (response.status !== 206) {
        void response.body?.cancel().catch(() => {});
        throw new Error("Audio server did not return a byte range.");
    }
    const range = response.headers.get("Content-Range");
    const match = range?.match(/^bytes (\d+)-(\d+)\/(?:\d+|\*)$/);
    if (range && (!match || Number(match[1]) !== start || Number(match[2]) >= start + length)) {
        void response.body?.cancel().catch(() => {});
        throw new Error("Invalid WAV byte range.");
    }
    // Content-Range is not necessarily exposed by CORS; validate the payload too.
    const bytes = await response.arrayBuffer();
    if (
        !bytes.byteLength ||
        bytes.byteLength > length ||
        (match && bytes.byteLength !== Number(match[2]) - start + 1)
    ) {
        throw new Error("Invalid WAV range length.");
    }
    return new DataView(bytes);
}

interface Format {
    channels: number;
    sampleRate: number;
    frameBytes: number;
    frames: number;
    dataOffset: number;
}

export class WavStream {
    private readonly recent = new Map<number, Promise<AudioBuffer>>();
    private readonly loopCache = new Map<number, Promise<AudioBuffer>>();
    private readonly openingFrames: number;
    private readonly openingEnd: number;
    private readonly blockFrames: number;
    private retainedLoop?: { start: number; end: number; limit: number };
    private readonly url: string;
    private readonly context: AudioContext;
    private readonly signal: AbortSignal;
    readonly format: Readonly<Format>;

    private constructor(url: string, context: AudioContext, signal: AbortSignal, format: Format) {
        this.url = url;
        this.context = context;
        this.signal = signal;
        this.format = format;
        this.blockFrames = Math.min(format.sampleRate * 2, Math.floor(RANGE_BYTES / format.frameBytes));
        this.openingFrames = Math.min(Math.floor(format.sampleRate / 2), this.blockFrames);
        this.openingEnd = this.openingFrames * 4;
    }

    static async open(url: string, context: AudioContext, signal: AbortSignal): Promise<WavStream> {
        let base = 0;
        let view = await readRange(url, base, HEADER_BYTES, signal);
        if (view.byteLength < 12 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645) {
            throw new Error("Expected a RIFF/WAVE file.");
        }
        const riffEnd = view.getUint32(4, true) + 8;
        let format: Omit<Format, "frames" | "dataOffset"> | undefined;
        for (let at = 12, chunks = 0; at + 8 <= riffEnd && chunks < 64; chunks++) {
            if (at + Math.min(24, riffEnd - at) > base + view.byteLength) {
                base = at;
                view = await readRange(url, base, Math.min(HEADER_BYTES, riffEnd - at), signal);
            }
            const offset = at - base;
            if (offset + 8 > view.byteLength) break;
            const id = view.getUint32(offset);
            const length = view.getUint32(offset + 4, true);
            const dataOffset = at + 8;
            if (dataOffset + length > riffEnd) break;
            if (id === 0x666d7420 && length >= 16 && offset + 24 <= view.byteLength) {
                const encoding = view.getUint16(offset + 8, true);
                const channels = view.getUint16(offset + 10, true);
                const sampleRate = view.getUint32(offset + 12, true);
                const frameBytes = view.getUint16(offset + 20, true);
                const bits = view.getUint16(offset + 22, true);
                if (
                    encoding !== 1 ||
                    bits !== 16 ||
                    channels < 1 ||
                    channels > 8 ||
                    frameBytes !== channels * 2 ||
                    sampleRate < 8000 ||
                    sampleRate > 96000
                ) {
                    throw new Error("Gapless streaming requires 16-bit PCM WAV.");
                }
                format = { channels, sampleRate, frameBytes };
            } else if (id === 0x64617461 && format && length > 0 && length % format.frameBytes === 0) {
                return new WavStream(url, context, signal, {
                    ...format,
                    dataOffset,
                    frames: length / format.frameBytes,
                });
            }
            at = dataOffset + length + (length & 1);
        }
        throw new Error("WAV format or sample data is missing.");
    }

    blockStart(frame: number): number {
        if (frame < this.openingFrames) return 0;
        if (frame < this.openingFrames * 2) return this.openingFrames;
        if (frame < this.openingEnd) return this.openingFrames * 2;
        return this.openingEnd + Math.floor((frame - this.openingEnd) / this.blockFrames) * this.blockFrames;
    }

    blockEnd(start: number): number {
        let count = this.blockFrames;
        if (start < this.openingFrames * 2) count = this.openingFrames;
        else if (start < this.openingEnd) count = this.openingFrames * 2;
        return Math.min(this.format.frames, start + count);
    }

    retainLoop(start: number, end: number): void {
        const first = this.blockStart(start);
        const bytesPerFrame = this.format.channels * Float32Array.BYTES_PER_ELEMENT;
        // When a loop exceeds the budget, keep its prefix so the jump still lands on cached audio.
        this.retainedLoop = { start: first, end, limit: first + Math.floor(LOOP_CACHE_BYTES / bytesPerFrame) };
    }

    readBlock(start: number): Promise<AudioBuffer> {
        const end = this.blockEnd(start);
        const loop = this.retainedLoop;
        const retain = loop && start >= loop.start && start < loop.end && end <= loop.limit;
        const cache = retain ? this.loopCache : this.recent;
        const cached = cache.get(start);
        if (cached) {
            if (!retain) {
                cache.delete(start);
                cache.set(start, cached);
            }
            return cached;
        }
        const pending = this.decodeBlock(start, end - start).catch((error: unknown) => {
            if (cache.get(start) === pending) cache.delete(start);
            throw error;
        });
        cache.set(start, pending);
        if (!retain && cache.size > RECENT_BLOCKS) cache.delete(cache.keys().next().value!);
        return pending;
    }

    private async decodeBlock(start: number, count: number): Promise<AudioBuffer> {
        const { channels, sampleRate, frameBytes, dataOffset } = this.format;
        const bytes = await readRange(this.url, dataOffset + start * frameBytes, count * frameBytes, this.signal);
        if (bytes.byteLength !== count * frameBytes) throw new Error("Incomplete WAV sample data.");
        const buffer = this.context.createBuffer(channels, count, sampleRate);
        for (let channel = 0; channel < channels; channel++) {
            const output = buffer.getChannelData(channel);
            for (let i = 0, offset = channel * 2; i < count; i++, offset += frameBytes) {
                output[i] = bytes.getInt16(offset, true) / 32768;
            }
        }
        return buffer;
    }
}
