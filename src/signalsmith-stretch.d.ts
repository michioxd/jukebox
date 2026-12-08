declare module "signalsmith-stretch" {
    export interface StretchNode extends AudioWorkletNode {
        start(options: { active: boolean; semitones: number }): Promise<unknown>;
    }

    const createStretch: {
        (context: AudioContext, options: AudioWorkletNodeOptions): Promise<StretchNode>;
        moduleUrl?: string;
    };
    export default createStretch;
}
