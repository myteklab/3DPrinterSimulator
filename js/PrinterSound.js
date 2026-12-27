/**
 * The sounds of a printer, made in the browser. Off until asked for: a room full of these is loud.
 *
 * A stepper motor hums at the rate it takes its steps, 5 a millimeter on a common belt drive
 * (200 steps a turn, 40 mm of belt), so a slant sounds two notes and a straight line one. The pitch
 * comes from the speed in the G-code and not from the playback speed, which would only shriek.
 * How loud each part is, and how bright, is set by ear.
 */
const STEPS_PER_MM = 5;
const SHORTEST_NOTE = 0.07; // seconds; at speed 100 some fifteen moves go by in one

class PrinterSound {
    constructor() {
        this.on = false;
        this.ctx = null;
        this.wasRunning = false;
        this.lastNote = 0;
        this.layer = 0;
        // Frames stop in a hidden tab, and whatever note was sounding would go on
        document.addEventListener('visibilitychange', () => {
            if (this.ctx && this.on) document.hidden ? this.ctx.suspend() : this.ctx.resume();
        });
    }

    /** Call from a click: a browser makes no sound before one. False where there is no Web Audio. */
    turn(on) {
        const Context = window.AudioContext || window.webkitAudioContext;
        if (!Context) return false;
        this.on = on;
        if (on && !this.ctx) this.build(new Context());
        if (this.ctx) on ? this.ctx.resume() : this.ctx.suspend();
        return true;
    }

    build(ctx) {
        this.ctx = ctx;
        this.box = ctx.createBiquadFilter(); // the walls of an enclosed printer take the top off
        this.box.type = 'lowpass';
        this.box.frequency.value = 5000;
        const limit = ctx.createDynamicsCompressor();
        this.box.connect(limit).connect(ctx.destination);

        const smooth = ctx.createBiquadFilter();
        smooth.type = 'lowpass';
        smooth.frequency.value = 1400;
        smooth.connect(this.box);
        this.motors = [0, 1, 2].map(() => {
            const osc = ctx.createOscillator(), gain = ctx.createGain();
            osc.type = 'sawtooth';
            osc.frequency.value = 125;
            gain.gain.value = 0;
            osc.connect(gain).connect(smooth);
            osc.start();
            return { osc, gain };
        });

        const length = ctx.sampleRate * 2;
        this.noise = ctx.createBuffer(1, length, ctx.sampleRate);
        const data = this.noise.getChannelData(0);
        for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
        this.fans = { hot: this.fan(1500), part: this.fan(700) };

        const knock = clatterSamples(ctx.sampleRate);
        this.knock = ctx.createBuffer(1, knock.length, ctx.sampleRate);
        this.knock.getChannelData(0).set(knock);
    }

    fan(pitch) {
        const { ctx } = this;
        const air = ctx.createBufferSource(), band = ctx.createBiquadFilter(), gain = ctx.createGain();
        air.buffer = this.noise;
        air.loop = true;
        band.type = 'bandpass';
        band.frequency.value = pitch;
        band.Q.value = 0.6;
        gain.gain.value = 0;
        air.connect(band).connect(gain).connect(this.box);
        air.start();
        return gain;
    }

    /** Slides to a level, and dies away by itself if no more frames come. */
    level(param, value, slide) {
        const now = this.ctx.currentTime;
        param.cancelScheduledValues(now);
        param.setTargetAtTime(value, now, slide);
        if (value) param.setTargetAtTime(0, now + 0.6, 0.2);
    }

    /** Once a frame. state: running, printing, falling, finished, command, style, plastic. */
    follow(state) {
        if (!this.on || !this.ctx) return;
        const { running, printing, command, style, plastic } = state;
        const now = this.ctx.currentTime;
        if (running && this.wasRunning && now - this.lastNote < SHORTEST_NOTE) return;
        if (!running) {
            if (this.wasRunning) {
                this.quiet();
                if (state.finished) this.beep();
            }
            this.wasRunning = false;
            return;
        }
        this.wasRunning = true;
        this.lastNote = now;
        this.box.frequency.setTargetAtTime(style === 'cube' ? 1300 : 5000, now, 0.1);
        this.level(this.fans.hot.gain, 0.02, 0.4);
        // The fan on the plastic stays off for the first layer, which has to stick, and for ABS,
        // which cracks and lifts if it cools fast.
        const cooled = printing && plastic !== 'abs' && command && command.layer > 1;
        this.level(this.fans.part.gain, cooled ? 0.05 : 0, 0.5);

        const speeds = printing && command && !state.falling ? motorSpeeds(command, style) : [0, 0, 0];
        this.motors.forEach(({ osc, gain }, i) => {
            const pitch = speeds[i] * STEPS_PER_MM;
            if (pitch > 15) osc.frequency.setTargetAtTime(pitch, now, 0.008);
            this.level(gain.gain, pitch > 15 ? 0.05 : 0, 0.012);
        });
        if (printing && command && command.layer !== this.layer) {
            if (command.layer > this.layer && this.layer) this.tone(230, 0.05, 0.03); // the plate or the bar steps up
            this.layer = command.layer;
        }
    }

    quiet() {
        this.layer = 0;
        for (const { gain } of this.motors) this.level(gain.gain, 0, 0.02);
        for (const gain of Object.values(this.fans)) this.level(gain.gain, 0, 0.5);
    }

    tone(pitch, seconds, loud, after = 0) {
        const { ctx } = this, at = ctx.currentTime + after;
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.value = pitch;
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(loud, at + 0.005);
        gain.gain.setValueAtTime(loud, at + seconds);
        gain.gain.linearRampToValueAtTime(0, at + seconds + 0.02);
        osc.connect(gain).connect(this.box);
        osc.start(at);
        osc.stop(at + seconds + 0.05);
    }

    beep() {
        for (let i = 0; i < 3; i++) this.tone(1900, 0.1, 0.025, 0.2 + i * 0.22);
    }

    /** A part landing on the plate: light, hollow plastic. */
    clatter() {
        if (!this.on || !this.ctx) return;
        const hit = this.ctx.createBufferSource();
        hit.buffer = this.knock;
        hit.connect(this.ctx.destination); // past the limiter, which held it down to the hum
        hit.start();
    }
}

/**
 * Three knocks, each quieter: noise through a narrow band at 850 Hz, dying away. Worked out here and
 * not with audio nodes so that its peak can be set, and from the same noise every time: left to
 * chance, some visits were three times as loud as others.
 */
function clatterSamples(rate, peak = 0.45) {
    const out = new Float32Array(Math.ceil(rate * 0.25));
    let seed = 1;
    const noise = () => (seed = seed * 16807 % 2147483647) / 1073741823.5 - 1;
    const turn = 2 * Math.PI * 850 / rate, a = Math.sin(turn) / 6;
    for (const [after, loud] of [[0, 1], [0.09, 0.4], [0.15, 0.16]]) {
        const start = Math.round(after * rate), length = Math.round(0.1 * rate);
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        for (let i = 0; i < length; i++) {
            const x = noise();
            const y = (a * (x - x2) + 2 * Math.cos(turn) * y1 - (1 - a) * y2) / (1 + a);
            x2 = x1; x1 = x; y2 = y1; y1 = y;
            out[start + i] += y * loud * Math.exp(-i / rate * 90) * Math.min(1, i / rate * 1000); // the first millisecond fades in, or it clicks
        }
    }
    const top = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    return out.map(v => v / top * peak);
}

/** How fast each belt runs during a move, in mm a second. */
function motorSpeeds({ from, to, speed }, style) {
    const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy);
    if (length < 1e-6) return [0, 0, 0];
    const vx = dx / length * speed, vy = dy / length * speed;
    if (style !== 'delta') return [Math.abs(vx), Math.abs(vy), 0];
    // Every move on a delta runs all three towers. The sizes are buildDelta's.
    const mx = (from.x + to.x) / 2, my = (from.y + to.y) / 2;
    return [90, 210, 330].map(a => {
        const px = mx - Math.cos(a * Math.PI / 180) * 134, py = my - Math.sin(a * Math.PI / 180) * 134;
        return Math.abs((px * vx + py * vy) / Math.sqrt(315 * 315 - px * px - py * py));
    });
}
