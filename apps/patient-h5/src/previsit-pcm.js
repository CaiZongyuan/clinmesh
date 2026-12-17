// Converts arbitrary AudioContext sample rate mono audio into 16 kHz PCM16 (~100 ms chunks).
const TARGET_SAMPLE_RATE = 16_000
const CHUNK_SAMPLES = 1_600

class PrevisitPcm extends AudioWorkletProcessor {
  constructor() {
    super()
    const sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : TARGET_SAMPLE_RATE
    this._buffer = new Int16Array(CHUNK_SAMPLES)
    this._filled = 0
    this._ratio = sr / TARGET_SAMPLE_RATE
    this._phase = 0
    this._lastRms = 0
    this.port.onmessage = (event) => {
      if (event.data === 'flush' && this._filled > 0) {
        const out = this._buffer.slice(0, this._filled)
        this._filled = 0
        this.port.postMessage({ pcm: out.buffer, rms: this._lastRms }, [out.buffer])
      }
    }
  }

  _pushSample(sample) {
    const clamped = Math.max(-1, Math.min(1, sample))
    this._buffer[this._filled++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    if (this._filled >= CHUNK_SAMPLES) {
      const out = this._buffer.slice(0, this._filled)
      this._filled = 0
      this.port.postMessage({ pcm: out.buffer, rms: this._lastRms }, [out.buffer])
    }
  }

  process(inputs) {
    const channel = inputs[0]?.[0]
    if (!channel || channel.length === 0) return true

    let sumSq = 0
    for (let i = 0; i < channel.length; i += 1) {
      const s = channel[i]
      sumSq += s * s
    }
    this._lastRms = Math.min(1, Math.sqrt(sumSq / channel.length) * 3.5)

    if (this._ratio <= 1.001) {
      for (let i = 0; i < channel.length; i += 1) {
        this._pushSample(channel[i])
      }
      return true
    }

    let pos = this._phase
    while (pos < channel.length) {
      const idx = Math.floor(pos)
      const next = Math.min(channel.length - 1, idx + 1)
      const frac = pos - idx
      const sample = channel[idx] * (1 - frac) + channel[next] * frac
      this._pushSample(sample)
      pos += this._ratio
    }
    this._phase = pos - channel.length
    return true
  }
}

registerProcessor('previsit-pcm', PrevisitPcm)
