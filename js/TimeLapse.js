/**
 * The time-lapse panel, and saving it as a video. PrinterSimulator plays the time-lapse itself,
 * one picture for each layer with the head out of the way, as the camera on a real printer takes them.
 */
const timeLapse = { recorder: null, chunks: [], cancelled: false };

function initTimeLapse() {
    document.getElementById('lapse-btn').addEventListener('click', () => {
        if (simulator.lapse) simulator.stopLapse();
        else playTimeLapse();
    });
    document.getElementById('lapse-save').addEventListener('click', recordTimeLapse);
    simulator.onLapse = showLapse;
    // Frames stop in a hidden tab, so the video would hold one picture until it came back
    let left = false;
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && timeLapse.recorder) {
            simulator.stopLapse();
            left = true;
        } else if (!document.hidden && left) {
            left = false; // said on the way back, when there is someone to read it
            showToast('The recording stopped because you left this tab. Press Save video to try again.', 'info', 6000);
        }
    });
}

/** Twenty layers a second, but never too short to follow or too long to sit through. */
function lapseSeconds(layers) {
    return Math.min(12, Math.max(5, layers / 20));
}

function playTimeLapse() {
    return simulator.startLapse(lapseSeconds(simulator.layerTops.length));
}

/** From the simulator: the layer on show, or null once it is over. done is false if it was cut short. */
function showLapse(layer, done) {
    const button = document.getElementById('lapse-btn'), text = document.getElementById('lapse-text');
    const recording = !!timeLapse.recorder;
    if (layer !== null) {
        button.textContent = 'Stop';
        document.getElementById('lapse-save').disabled = recording;
        text.textContent = `${recording ? 'Recording. ' : ''}Layer ${layer} of ${simulator.layerTops.length}`;
        return;
    }
    button.textContent = 'Time-lapse';
    document.getElementById('lapse-save').disabled = false;
    offerTimeLapse();
    if (recording) {
        timeLapse.cancelled = !done;
        timeLapse.recorder.stop();
    }
}

function lapseSummary() {
    const seconds = Math.round(lapseSeconds(simulator.layerTops.length));
    return estimate ? `${estimateText(estimate).split(' \u00B7 ')[0]} of printing in ${seconds} seconds` : `The whole print in ${seconds} seconds`;
}

/** Called four times a second with the layers standing still on the plate, 0 while printing. */
function offerTimeLapse() {
    const ready = simulator.isFinished();
    const button = document.getElementById('lapse-btn');
    button.disabled = !ready;
    button.title = ready ? 'Watch the whole print again in a few seconds, one picture for each layer' : 'Finish a print first';
    // The card comes with the finished print and stays, so that pressing Time-lapse moves nothing
    const card = document.getElementById('lapse-card'), text = document.getElementById('lapse-text');
    if (ready && card.hidden) document.getElementById('lapse-save').hidden = !videoType();
    card.hidden = !ready;
    if (!ready) return;
    const summary = lapseSummary();
    text.dataset.widest = summary;
    if (!simulator.lapse && text.textContent !== summary) text.textContent = summary;
}

function videoType() {
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) return null;
    // MP4 opens in more places, but not every browser can write one
    return ['video/mp4;codecs=avc1.42E01F', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'].find(t => MediaRecorder.isTypeSupported(t)) || null;
}

function recordTimeLapse() {
    if (timeLapse.recorder) return;
    simulator.stopLapse();
    // A sheet of its own: 720 lines whatever the window is, and even sides, which MP4 needs
    const view = simulator.canvas, sheet = document.createElement('canvas');
    sheet.height = 720;
    sheet.width = Math.min(1280, Math.round(720 * view.width / view.height / 2) * 2);
    const pen = sheet.getContext('2d');
    const draw = () => {
        const wide = view.height * sheet.width / sheet.height;
        pen.drawImage(view, (view.width - wide) / 2, 0, wide, view.height, 0, 0, sheet.width, sheet.height);
    };
    let recorder;
    const type = videoType();
    try {
        recorder = new MediaRecorder(sheet.captureStream(30), { mimeType: type, videoBitsPerSecond: 5000000 });
    } catch (e) {
        console.error('Time-lapse recording failed:', e);
        showToast('This browser could not record the video.', 'error', 4000);
        return;
    }
    const each = simulator.scene.onAfterRenderObservable.add(draw);
    let started = 0;
    timeLapse.chunks = [];
    timeLapse.cancelled = false;
    recorder.onstart = () => { started = performance.now(); };
    recorder.ondataavailable = e => { if (e.data && e.data.size) timeLapse.chunks.push(e.data); };
    const finish = () => {
        simulator.scene.onAfterRenderObservable.remove(each);
        recorder.stream.getTracks().forEach(t => t.stop());
        timeLapse.recorder = null;
    };
    recorder.onerror = e => {
        console.error('Time-lapse recording failed:', e.error || e);
        timeLapse.cancelled = true;
        finish();
        simulator.stopLapse();
        showToast('This browser could not record the video.', 'error', 4000);
    };
    recorder.onstop = async () => {
        const length = performance.now() - started;
        finish();
        const chunks = timeLapse.chunks;
        timeLapse.chunks = [];
        if (timeLapse.cancelled) return;
        if (!chunks.length) {
            showToast('This browser could not record the video.', 'error', 4000);
            return;
        }
        const webm = type.startsWith('video/webm');
        let blob = new Blob(chunks, { type: type.split(';')[0] });
        if (webm) blob = new Blob([webmWithLength(await blob.arrayBuffer(), length)], { type: 'video/webm' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${lapseName()}.${webm ? 'webm' : 'mp4'}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        showToast('The video is in your Downloads.', 'success', 4000);
    };
    timeLapse.recorder = recorder;
    if (!playTimeLapse()) {
        finish();
        return;
    }
    simulator.scene.render(); // or the video opens on the finished print, or on black
    recorder.start();
}

function lapseName() {
    const model = !learningMode && loadedModels[0] ? loadedModels[0].name : '';
    return `${model.replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'print'}-time-lapse`;
}

/**
 * Chrome writes a WebM without saying how long it is, so players show 0:00 and cannot skip.
 * This puts the length in the file's Info block. A file laid out any other way is left alone.
 */
function webmWithLength(buffer, ms) {
    const u = new Uint8Array(buffer);
    // Both kinds of number say how many bytes they take by where their first 1 bit is
    const number = (at, keepMark) => {
        let len = 1;
        while (len <= 8 && !(u[at] & (0x80 >> (len - 1)))) len++;
        if (len > 8 || at + len > u.length) throw new Error('not WebM');
        let v = keepMark ? u[at] : u[at] & (0xff >> len), full = (u[at] & (0xff >> len)) === (0xff >> len);
        for (let i = 1; i < len; i++) { v = v * 256 + u[at + i]; full = full && u[at + i] === 0xff; }
        return { v, len, unknown: full };
    };
    const block = at => {
        const id = number(at, true), size = number(at + id.len);
        return { id: id.v, sizeAt: at + id.len, size, body: at + id.len + size.len, end: at + id.len + size.len + size.v };
    };
    const grow = (out, { sizeAt, size }, by) => {
        let v = size.v + by;
        if (v >= 2 ** (7 * size.len) - 1) throw new Error('no room');
        for (let i = size.len - 1; i >= 0; i--) { out[sizeAt + i] = v % 256; v = Math.floor(v / 256); }
        out[sizeAt] |= 0x80 >> (size.len - 1);
    };
    try {
        const segment = block(block(0).end), info = block(segment.body);
        if (segment.id !== 0x18538067 || info.id !== 0x1549a966 || info.size.unknown) return buffer;
        let scale = 1e6;
        for (let at = info.body; at < info.end;) {
            const b = block(at);
            if (b.id === 0x4489) return buffer; // it says already
            if (b.id === 0x2ad7b1) scale = u.subarray(b.body, b.end).reduce((v, x) => v * 256 + x, 0) || scale;
            at = b.end;
        }
        const length = new Uint8Array(11);
        length.set([0x44, 0x89, 0x88]);
        new DataView(length.buffer).setFloat64(3, ms * 1e6 / scale);
        const out = new Uint8Array(u.length + 11);
        out.set(u.subarray(0, info.end));
        out.set(length, info.end);
        out.set(u.subarray(info.end), info.end + 11);
        grow(out, info, 11);
        if (!segment.size.unknown) grow(out, segment, 11);
        return out.buffer;
    } catch (e) {
        return buffer;
    }
}
