const HEADER_BYTES = 4096;
const CACHE_BLOCKS = 8;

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
    private readonly cache = new Map<number, Promise<AudioBuffer>>();
    readonly blockFrames: number;
    private readonly url: string;
    private readonly context: AudioContext;
    private readonly signal: AbortSignal;
    readonly format: Readonly<Format>;

    private constructor(url: string, context: AudioContext, signal: AbortSignal, format: Format) {
        this.url = url;
        this.context = context;
        this.signal = signal;
        this.format = format;
        this.blockFrames = Math.floor(format.sampleRate / 2);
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
        return Math.floor(frame / this.blockFrames) * this.blockFrames;
    }

    readBlock(start: number): Promise<AudioBuffer> {
        const cached = this.cache.get(start);
        if (cached) {
            this.cache.delete(start);
            this.cache.set(start, cached);
            return cached;
        }
        const pending = this.decodeBlock(start).catch((error: unknown) => {
            if (this.cache.get(start) === pending) this.cache.delete(start);
            throw error;
        });
        this.cache.set(start, pending);
        if (this.cache.size > CACHE_BLOCKS) this.cache.delete(this.cache.keys().next().value!);
        return pending;
    }

    private async decodeBlock(start: number): Promise<AudioBuffer> {
        const { frames, channels, sampleRate, frameBytes, dataOffset } = this.format;
        const count = Math.min(this.blockFrames, frames - start);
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
