import processorUrl from "signalsmith-stretch?url&no-inline";
import createStretch from "signalsmith-stretch";

export async function createPitchProcessor(context: AudioContext, channels: number) {
    createStretch.moduleUrl = processorUrl;
    return createStretch(context, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [channels] });
}
