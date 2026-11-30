class Capture extends AudioWorkletProcessor {
  process(inputs) {
    const channels = inputs[0];
    if (channels?.length) {
      const pcm = new Int16Array(channels[0].length);
      for (let i = 0; i < pcm.length; i++) {
        let value = 0;
        for (const channel of channels) value += channel[i] / channels.length;
        pcm[i] = Math.max(-1, Math.min(1, value)) * (value < 0 ? 32768 : 32767);
      }
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('capture', Capture);
