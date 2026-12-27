// Warm, non-intrusive YouTube Shorts BGM groove + crisp comic SE engine (Web Audio API)
// Runs gently ducked underneath the neural Japanese voice narration.

export type DopagakiSeType = "don" | "swoosh" | "shakin" | "pop" | "tension" | "laugh";

const CHORD_PROGRESSIONS: Record<string, number[][]> = {
  comedy: [
    [261.63, 329.63, 392.0, 493.88], // Cmaj7
    [293.66, 349.23, 440.0, 523.25], // Dm7
    [329.63, 392.0, 493.88, 587.33], // Em7
    [246.94, 293.66, 392.0, 493.88], // G6
  ],
  hype: [
    [220.0, 261.63, 329.63, 392.0], // Am7
    [174.61, 220.0, 261.63, 329.63], // Fmaj7
    [196.0, 246.94, 293.66, 392.0], // G
    [261.63, 329.63, 392.0, 523.25], // C
  ],
  chill: [
    [174.61, 220.0, 261.63, 329.63], // Fmaj7
    [164.81, 196.0, 246.94, 293.66], // Em7
    [146.83, 174.61, 220.0, 261.63], // Dm7
    [130.81, 164.81, 196.0, 246.94], // Cmaj7
  ],
};

class DopagakiSoundEngine {
  private ctx: AudioContext | null = null;
  private enabled = true;
  private bgmTimer: number | null = null;
  private bgmStep = 0;
  private bgmMood = "comedy";
  private bgmBpm = 124;

  public unlock(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => undefined);
    }
    return this.ctx;
  }

  public setEnabled(next: boolean): boolean {
    this.enabled = next;
    if (next) {
      this.unlock();
      this.play("pop");
    } else {
      this.stopBgm();
    }
    return this.enabled;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public startBgm(bpm = 124, mood = "comedy"): void {
    this.bgmBpm = Math.max(96, Math.min(150, bpm || 124));
    this.bgmMood = mood || "comedy";
    if (!this.enabled) return;
    const ctx = this.unlock();
    if (!ctx) return;
    this.stopBgm();

    const eighthMs = Math.round((60000 / this.bgmBpm) / 2);
    const tick = () => {
      if (!this.enabled || !this.ctx || this.ctx.state !== "running") return;
      const step = this.bgmStep++;
      const now = this.ctx.currentTime;
      const progKey =
        this.bgmMood === "hype" || this.bgmMood === "chaos"
          ? "hype"
          : this.bgmMood === "chill" || this.bgmMood === "wholesome" || this.bgmMood === "mystery"
            ? "chill"
            : "comedy";
      const chords = CHORD_PROGRESSIONS[progKey];
      const chord = chords[Math.floor(step / 8) % chords.length];

      // Soft warm Rhodes/marimba chord on bar start & upbeat off-beat
      if (step % 8 === 0 || step % 8 === 3 || step % 8 === 6) {
        const gainVal = step % 8 === 0 ? 0.024 : 0.015;
        for (const freq of chord.slice(0, 3)) {
          const osc = this.ctx.createOscillator();
          const gain = this.ctx.createGain();
          osc.type = "triangle";
          osc.frequency.setValueAtTime(freq, now);
          gain.gain.setValueAtTime(0.0001, now);
          gain.gain.linearRampToValueAtTime(gainVal, now + 0.018);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.36);
          osc.connect(gain);
          gain.connect(this.ctx.destination);
          osc.start(now);
          osc.stop(now + 0.38);
        }
      }

      // Soft punchy bass pulse on beats 1 and 3
      if (step % 4 === 0) {
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(chord[0] * 0.5, now);
        gain.gain.setValueAtTime(0.045, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + 0.18);
      }

      // Gentle crisp shaker/hi-hat tick on off-beats
      if (step % 2 === 1) {
        const bufLen = Math.floor(this.ctx.sampleRate * 0.025);
        const buf = this.ctx.createBuffer(1, bufLen, this.ctx.sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < bufLen; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / bufLen);
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        const hp = this.ctx.createBiquadFilter();
        hp.type = "highpass";
        hp.frequency.value = 6500;
        const gain = this.ctx.createGain();
        gain.gain.setValueAtTime(0.016, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.025);
        src.connect(hp);
        hp.connect(gain);
        gain.connect(this.ctx.destination);
        src.start(now);
      }
    };

    tick();
    this.bgmTimer = window.setInterval(tick, eighthMs);
  }

  public stopBgm(): void {
    if (this.bgmTimer !== null) {
      window.clearInterval(this.bgmTimer);
      this.bgmTimer = null;
    }
  }

  public play(type: DopagakiSeType): void {
    if (!this.enabled) return;
    const ctx = this.unlock();
    if (!ctx || ctx.state !== "running") return;

    const now = ctx.currentTime;
    try {
      if (type === "don") {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(150, now);
        osc.frequency.exponentialRampToValueAtTime(42, now + 0.22);
        gain.gain.setValueAtTime(0.22, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.27);
        return;
      }

      if (type === "swoosh") {
        const bufferSize = Math.floor(ctx.sampleRate * 0.14);
        const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) {
          data[i] = (Math.random() * 2 - 1) * (1 - i / bufferSize);
        }
        const noise = ctx.createBufferSource();
        noise.buffer = buffer;
        const filter = ctx.createBiquadFilter();
        filter.type = "bandpass";
        filter.frequency.setValueAtTime(480, now);
        filter.frequency.exponentialRampToValueAtTime(2200, now + 0.13);
        filter.Q.value = 1.6;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.11, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
        noise.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        noise.start(now);
        return;
      }

      if (type === "shakin") {
        [880, 1318.5, 1760].forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(freq, now + idx * 0.032);
          gain.gain.setValueAtTime(0.08, now + idx * 0.032);
          gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.032 + 0.2);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + idx * 0.032);
          osc.stop(now + idx * 0.032 + 0.22);
        });
        return;
      }

      if (type === "tension") {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(120, now);
        osc.frequency.linearRampToValueAtTime(160, now + 0.2);
        gain.gain.setValueAtTime(0.1, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.24);
        return;
      }

      if (type === "laugh") {
        [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "triangle";
          osc.frequency.setValueAtTime(freq, now + idx * 0.04);
          gain.gain.setValueAtTime(0.09, now + idx * 0.04);
          gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.04 + 0.1);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + idx * 0.04);
          osc.stop(now + idx * 0.04 + 0.12);
        });
        return;
      }

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(380, now);
      osc.frequency.exponentialRampToValueAtTime(720, now + 0.075);
      gain.gain.setValueAtTime(0.11, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.11);
    } catch {
      // Ignore audio errors
    }
  }
}

export const dopagakiAudio = new DopagakiSoundEngine();
