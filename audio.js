(() => {
  // Slow, calming chord bed in D major-ish harmony (frequencies in Hz).
  const MUSIC_CHORDS = [
    {
      root: 73.42, // D2
      pad: [146.83, 185.0, 220.0, 277.18], // Dmaj7
      arp: [587.33, 659.25, 739.99, 880.0, 987.77],
    },
    {
      root: 61.74, // B1
      pad: [123.47, 146.83, 185.0, 220.0], // Bm7
      arp: [493.88, 587.33, 659.25, 739.99, 880.0],
    },
    {
      root: 49.0, // G1
      pad: [98.0, 123.47, 146.83, 185.0], // Gmaj7
      arp: [587.33, 739.99, 783.99, 880.0, 987.77],
    },
    {
      root: 55.0, // A1
      pad: [110.0, 138.59, 164.81, 207.65], // Amaj7
      arp: [554.37, 659.25, 739.99, 830.61, 880.0],
    },
  ];
  const MUSIC_ARP_PATTERNS = [
    [0, -1, 2, 1, -1, 3, 2, 4],
    [0, 2, -1, 1, 3, -1, 2, 4],
    [1, -1, 2, 3, -1, 4, 2, -1],
    [0, -1, 1, 2, -1, 3, 4, -1],
  ];

  class SoundEngine {
    constructor() {
      this.ctx = null;
      this.muted = false;
      this.noiseBuffer = null;
      this.thrustGain = null;
      this.thrustFilter = null;
      this.thrustRunning = false;
      this.lastRefuelTick = 0;
      this.musicGain = null;
      this.musicEcho = null;
      this.musicTimer = null;
      this.musicVolume = 0.5;
      this.musicBeat = 0.8;
      this.musicNextTime = 0;
      this.musicStep = 0;
      this.thrustSource = null;
      this.wantsSound = false;

      // Kill all audio the instant the page is closed/navigated away so a
      // lingering AudioContext or scheduled pad tail can never keep playing.
      const shutdown = () => this.shutdown();
      window.addEventListener("pagehide", shutdown);
      window.addEventListener("beforeunload", shutdown);
      document.addEventListener("freeze", shutdown);
      window.addEventListener("pageshow", () => {
        if (this.wantsSound) this.unlock();
      });
    }

    shutdown() {
      if (this.musicTimer) {
        clearInterval(this.musicTimer);
        this.musicTimer = null;
      }
      if (this.thrustSource) {
        try { this.thrustSource.stop(); } catch { /* already stopped */ }
        this.thrustSource = null;
      }
      this.thrustRunning = false;
      this.thrustGain = null;
      this.thrustFilter = null;
      this.musicGain = null;
      this.musicEcho = null;
      const ctx = this.ctx;
      this.ctx = null;
      this.noiseBuffer = null;
      if (ctx) {
        try {
          const closing = ctx.close();
          if (closing && closing.catch) closing.catch(() => {});
        } catch { /* ignore */ }
      }
    }

    unlock() {
      this.wantsSound = true;
      if (this.ctx) {
        if (this.ctx.state === "suspended") {
          this.ctx.resume().catch(() => {});
        }
        if (!this.musicTimer) this._startMusic();
        return;
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      this.ctx = new AudioCtx();
      this.noiseBuffer = this._createNoiseBuffer();
      this._setupThrustLoop();
      this._setupMusic();
      this._startMusic();
    }

    setMuted(muted) {
      this.muted = Boolean(muted);
      if (this.muted && this.thrustGain && this.ctx) {
        this.thrustGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.03);
      }
      if (this.musicGain && this.ctx) {
        this.musicGain.gain.setTargetAtTime(this.muted ? 0 : this.musicVolume, this.ctx.currentTime, 0.08);
      }
    }

    toggleMute() {
      this.setMuted(!this.muted);
      return this.muted;
    }

    _createNoiseBuffer() {
      const sampleRate = this.ctx.sampleRate;
      const length = sampleRate * 1.2;
      const buffer = this.ctx.createBuffer(1, length, sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i += 1) {
        data[i] = Math.random() * 2 - 1;
      }
      return buffer;
    }

    _setupThrustLoop() {
      if (!this.ctx || !this.noiseBuffer) return;
      const source = this.ctx.createBufferSource();
      source.buffer = this.noiseBuffer;
      source.loop = true;

      const filter = this.ctx.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.value = 340;
      filter.Q.value = 0.7;

      const gain = this.ctx.createGain();
      gain.gain.value = 0;

      source.connect(filter);
      filter.connect(gain);
      gain.connect(this.ctx.destination);
      source.start();

      this.thrustSource = source;
      this.thrustFilter = filter;
      this.thrustGain = gain;
      this.thrustRunning = true;
    }

    setThrust(intensity) {
      if (!this.ctx || !this.thrustRunning || !this.thrustGain) return;
      const now = this.ctx.currentTime;
      const target = this.muted ? 0 : Math.min(0.085, Math.max(0, intensity * 0.08));
      this.thrustGain.gain.setTargetAtTime(target, now, 0.04);
      this.thrustFilter.frequency.setTargetAtTime(260 + intensity * 260, now, 0.05);
    }

    // ---------- Procedural ambient background music ----------
    _setupMusic() {
      if (!this.ctx || this.musicGain) return;
      const ctx = this.ctx;
      const bus = ctx.createGain();
      bus.gain.value = this.muted ? 0 : this.musicVolume;

      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 1500;
      filter.Q.value = 0.35;
      bus.connect(filter);
      filter.connect(ctx.destination);

      // Very slow filter drift keeps the pad breathing rather than static.
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.045;
      const lfoDepth = ctx.createGain();
      lfoDepth.gain.value = 380;
      lfo.connect(lfoDepth);
      lfoDepth.connect(filter.frequency);
      lfo.start();

      // Soft echo bus for the sparse arpeggio plucks.
      const delay = ctx.createDelay(1.5);
      delay.delayTime.value = this.musicBeat * 0.75;
      const feedback = ctx.createGain();
      feedback.gain.value = 0.32;
      const echoFilter = ctx.createBiquadFilter();
      echoFilter.type = "lowpass";
      echoFilter.frequency.value = 2000;
      delay.connect(echoFilter);
      echoFilter.connect(feedback);
      feedback.connect(delay);
      delay.connect(bus);

      this.musicGain = bus;
      this.musicEcho = delay;
    }

    _startMusic() {
      if (!this.ctx || !this.musicGain || this.musicTimer) return;
      this.musicNextTime = this.ctx.currentTime + 0.12;
      this.musicStep = 0;
      this.musicTimer = setInterval(() => this._musicTick(), 180);
      this._musicTick();
    }

    _musicTick() {
      if (!this.ctx || !this.musicGain) return;
      const now = this.ctx.currentTime;
      if (this.musicNextTime < now - 0.4) this.musicNextTime = now + 0.05;
      const eighth = this.musicBeat / 2;
      while (this.musicNextTime < now + 0.55) {
        const step = this.musicStep;
        if (step % 8 === 0) {
          const chordIndex = Math.floor(step / 8) % MUSIC_CHORDS.length;
          this._scheduleChord(chordIndex, this.musicNextTime);
        }
        this._schedulePluck(step, this.musicNextTime);
        this.musicStep += 1;
        this.musicNextTime += eighth;
      }
    }

    _scheduleChord(index, time) {
      const ctx = this.ctx;
      if (!ctx) return;
      const chord = MUSIC_CHORDS[index];
      if (!chord) return;
      const barLen = this.musicBeat * 4;

      // Warm low root note
      this._musicVoice("sine", chord.root, time, barLen + 1.4, 0.45, 1.7, 0.06, 0);

      // Shimmering detuned pad voices
      chord.pad.forEach((freq, i) => {
        this._musicVoice("sine", freq, time, barLen + 1.8, 1.15, 2.1, 0.032, i % 2 ? 4 : -4);
        this._musicVoice(
          "triangle",
          freq * 0.998,
          time + 0.05,
          barLen + 1.6,
          1.3,
          2.1,
          0.014,
          i % 2 ? -7 : 7,
        );
      });
    }

    _musicVoice(type, freq, startTime, duration, attack, release, volume, detune = 0) {
      const ctx = this.ctx;
      if (!ctx || !this.musicGain) return;
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, startTime);
      if (detune) osc.detune.setValueAtTime(detune, startTime);
      const gain = ctx.createGain();
      const endTime = startTime + duration;
      const releaseStart = Math.max(startTime + attack, endTime - release);
      gain.gain.setValueAtTime(0.0001, startTime);
      gain.gain.linearRampToValueAtTime(volume, startTime + attack);
      gain.gain.setValueAtTime(volume, releaseStart);
      gain.gain.exponentialRampToValueAtTime(0.0001, endTime);
      osc.connect(gain);
      gain.connect(this.musicGain);
      osc.start(startTime);
      osc.stop(endTime + 0.05);
    }

    _schedulePluck(step, time) {
      const ctx = this.ctx;
      if (!ctx || !this.musicGain) return;
      const bar = Math.floor(step / 8);
      const chord = MUSIC_CHORDS[bar % MUSIC_CHORDS.length];
      const pattern = MUSIC_ARP_PATTERNS[bar % MUSIC_ARP_PATTERNS.length];
      const idx = pattern[step % 8];
      if (idx < 0) return;
      const baseFreq = chord.arp[idx % chord.arp.length];
      const freq = step % 8 === 7 && bar % 2 === 1 ? baseFreq * 2 : baseFreq;
      const at = time + 0.01;

      const osc = ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, at);
      const gain = ctx.createGain();
      const vol = step % 2 === 0 ? 0.048 : 0.03;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.linearRampToValueAtTime(vol, at + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 1.0);

      // Quiet octave shimmer
      const shimmer = ctx.createOscillator();
      shimmer.type = "sine";
      shimmer.frequency.setValueAtTime(freq * 2.002, at);
      const shimmerGain = ctx.createGain();
      shimmerGain.gain.setValueAtTime(0.0001, at);
      shimmerGain.gain.linearRampToValueAtTime(vol * 0.18, at + 0.02);
      shimmerGain.gain.exponentialRampToValueAtTime(0.0001, at + 0.7);

      let out = gain;
      if (ctx.createStereoPanner) {
        const panner = ctx.createStereoPanner();
        panner.pan.setValueAtTime(((step % 4) - 1.5) * 0.24, at);
        gain.connect(panner);
        shimmerGain.connect(panner);
        panner.connect(this.musicGain);
        if (this.musicEcho) panner.connect(this.musicEcho);
        out = null;
      }
      osc.connect(gain);
      shimmer.connect(shimmerGain);
      if (out) {
        gain.connect(this.musicGain);
        shimmerGain.connect(this.musicGain);
        if (this.musicEcho) {
          gain.connect(this.musicEcho);
          shimmerGain.connect(this.musicEcho);
        }
      }
      osc.start(at);
      osc.stop(at + 1.05);
      shimmer.start(at);
      shimmer.stop(at + 0.76);
    }

    _tone(type, freqStart, freqEnd, duration, volume = 0.1, delay = 0) {
      if (this.muted || !this.ctx) return;
      const now = this.ctx.currentTime + delay;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freqStart, now);
      if (freqEnd !== freqStart) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), now + duration);
      }
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(volume, now + Math.min(0.015, duration * 0.25));
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    }

    _noise(duration, filterFreq, volume = 0.14) {
      if (this.muted || !this.ctx || !this.noiseBuffer) return;
      const now = this.ctx.currentTime;
      const source = this.ctx.createBufferSource();
      source.buffer = this.noiseBuffer;

      const filter = this.ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(filterFreq, now);
      filter.frequency.exponentialRampToValueAtTime(80, now + duration);

      const gain = this.ctx.createGain();
      gain.gain.setValueAtTime(volume, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      source.connect(filter);
      filter.connect(gain);
      gain.connect(this.ctx.destination);
      source.start(now);
      source.stop(now + duration + 0.02);
    }

    click() {
      this._tone("triangle", 520, 680, 0.06, 0.06);
    }

    coin() {
      this._tone("sine", 880, 1175, 0.08, 0.08);
      this._tone("sine", 1320, 1568, 0.12, 0.06, 0.05);
    }

    pickup() {
      this._tone("triangle", 420, 560, 0.09, 0.09, 0);
      this._tone("triangle", 560, 740, 0.12, 0.09, 0.07);
    }

    dropoff() {
      this._tone("triangle", 523.25, 523.25, 0.1, 0.09, 0);
      this._tone("triangle", 659.25, 659.25, 0.1, 0.09, 0.07);
      this._tone("triangle", 783.99, 1046.5, 0.22, 0.1, 0.14);
    }

    land(soft = true) {
      if (soft) {
        this._tone("sine", 165, 88, 0.08, 0.06);
      } else {
        this._tone("sawtooth", 140, 60, 0.14, 0.08);
        this._noise(0.12, 420, 0.08);
      }
    }

    bounce(intensity = 0.5) {
      const clamped = Math.min(1, Math.max(0.2, intensity));
      this._tone("sine", 120 + clamped * 45, 78, 0.11, 0.055 * clamped);
      this._tone("triangle", 190 + clamped * 60, 110, 0.07, 0.03 * clamped, 0.015);
    }

    bump(intensity = 0.6) {
      const clamped = Math.min(1, Math.max(0.2, intensity));
      this._tone("sawtooth", 150 + clamped * 60, 55, 0.14, 0.07 * clamped);
      this._noise(0.12, 600, 0.08 * clamped);
    }

    refuelTick() {
      if (this.muted || !this.ctx) return;
      const now = performance.now();
      if (now - this.lastRefuelTick < 110) return;
      this.lastRefuelTick = now;
      this._tone("sine", 620, 780, 0.045, 0.03);
    }

    powerup() {
      this._tone("sine", 587.33, 880, 0.11, 0.08, 0);
      this._tone("sine", 880, 1174.66, 0.14, 0.08, 0.07);
      this._tone("sine", 1174.66, 1567.98, 0.18, 0.07, 0.14);
    }

    explosion(big = false) {
      this._noise(big ? 0.55 : 0.34, big ? 900 : 620, big ? 0.22 : 0.14);
      this._tone("sawtooth", big ? 115 : 140, 28, big ? 0.48 : 0.26, big ? 0.14 : 0.09);
    }

    thrusterBreak() {
      this._noise(0.24, 950, 0.13);
      this._tone("sawtooth", 230, 58, 0.24, 0.09, 0);
      this._tone("square", 150, 46, 0.18, 0.05, 0.06);
    }

    levelComplete() {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((n, i) => {
        this._tone("triangle", n, n * 1.01, 0.22, 0.095, i * 0.095);
      });
    }

    portalOpen() {
      this._tone("sine", 293.66, 587.33, 0.26, 0.08, 0);
      this._tone("sine", 440, 880, 0.3, 0.075, 0.09);
      this._tone("triangle", 587.33, 1174.66, 0.36, 0.065, 0.18);
      this._noise(0.45, 1400, 0.05);
    }

    portalEnter() {
      this._tone("sine", 659.25, 1318.5, 0.2, 0.085, 0);
      this._tone("sine", 987.77, 1975.5, 0.24, 0.06, 0.07);
      this._noise(0.28, 1800, 0.06);
    }

    gameOver() {
      const notes = [392, 349.23, 311.13, 261.63];
      notes.forEach((n, i) => {
        this._tone("sawtooth", n, n * 0.98, 0.22, 0.06, i * 0.11);
      });
    }
  }

  window.SoundEngine = new SoundEngine();
})();
