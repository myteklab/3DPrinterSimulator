/**
 * What goes wrong in a print, worked out from the G-code before it runs. Off unless asked for.
 *
 * A height map holds the top of the plastic so far, so a new line is held up by exactly what is
 * under it: walls, infill, supports or the plate. Millimeters, plate axes (z up).
 *
 * Measured: how far ABS corners lift for a given length (Armillotta, Bellotti and Cavallaro 2018,
 * "Warpage of FDM parts", blocks printed in a 75 C chamber), and that the pull grows with the drop from the temperature
 * where the plastic goes stiff to the air around it (Wang, Xi and Jin 2007).
 * Common design rules: 45 degree overhangs and bridges up to 5 mm come out clean.
 * Estimates of ours, because nobody has published a number: how fast longer bridges sag, how well
 * a part grips the plate, and how much a brim adds. They are the constants marked below.
 */
const FAILURE_PLASTICS = {
    // sag: against PLA, which stiffens fastest under the fan (estimate). warp: 0 for the plastics
    // makers call free of it at normal settings. ABS is soft above about 105 C.
    pla: { sag: 1, warp: 0 },
    petg: { sag: 1.3, warp: 0 },
    tpu: { sag: 1.5, warp: 0 },
    abs: { sag: 1.5, warp: 1 }
};
const CLEAN_BRIDGE = 5;
const BRIDGE_SAG = 0.0006;    // estimate: about 0.1 mm over 20 mm, 1.2 mm over 50
const SIDE_HOLD = 1.5;        // estimate: a line this close to the layer below hangs on, drooping
const GRIP = 2.5;             // estimate: height in mm for each cubic mm of the footprint's stiffness
const CORNER_HOLD = 0.9;      // estimate: mm of lift a warm plate holds down, twice that with a brim
const STUCK = 0.4;            // estimate: share of a lifting part, from its middle out, that stays on the plate
const LOOSE_FILL = 0.12;      // estimate: share of a spaghetti pile that is plastic, the rest is air
const WARP_HEIGHT = 4;        // the study found the most lift in parts 2 to 4 mm tall

/** Flatness lost by an ABS bar of this length in a 75 C chamber, fitted to the study's table. */
function measuredWarp(length) {
    return 0.18 + 0.0037 * length + 0.0000165 * length * length;
}

function planFailures(commands, { plastic = 'pla', enclosed = false } = {}) {
    const stuff = FAILURE_PLASTICS[plastic] || FAILURE_PLASTICS.pla;
    const events = [], warps = [];

    // Runs of extrusion with no travel between them
    const lines = [];
    let box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    commands.forEach((c, i) => {
        if (!c.extruding) return;
        const last = lines[lines.length - 1];
        if (last && last.to === i && last.layer === c.layer) last.to = i + 1;
        else lines.push({ from: i, to: i + 1, layer: c.layer, z: c.to.z, part: c.part });
        for (const p of [c.from, c.to]) {
            box.x0 = Math.min(box.x0, p.x); box.x1 = Math.max(box.x1, p.x);
            box.y0 = Math.min(box.y0, p.y); box.y1 = Math.max(box.y1, p.y);
        }
    });
    if (!lines.length) return { events, warps };

    const cell = Math.max(0.2, Math.max(box.x1 - box.x0, box.y1 - box.y0) / 700);
    const nx = Math.ceil((box.x1 - box.x0 + 4) / cell), ny = Math.ceil((box.y1 - box.y0 + 4) / cell);
    const at = (x, y) => Math.floor((y - box.y0 + 2) / cell) * nx + Math.floor((x - box.x0 + 2) / cell);
    const top = new Float32Array(nx * ny);        // plastic so far; 0 is the bare plate
    const owner = new Int32Array(nx * ny);        // which line is there, plus one
    const newTop = new Float32Array(nx * ny).fill(-1);
    const newOwner = new Int32Array(nx * ny);
    let touched = [];

    // Lines that touch belong to one part. Each part adds up its own footprint on the plate.
    const parent = lines.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
    const foot = new Map(), curl = new Map(), loose = new Map();
    const newFoot = () => ({ n: 0, x: 0, y: 0, xx: 0, yy: 0, xy: 0, brim: false });
    const join = (a, b) => {
        a = find(a); b = find(b);
        if (a === b) return;
        parent[b] = a;
        const f = foot.get(b);
        if (f) {
            const g = foot.get(a) || newFoot();
            for (const k of ['n', 'x', 'y', 'xx', 'yy', 'xy']) g[k] += f[k];
            g.brim = g.brim || f.brim;
            foot.set(a, g);
            foot.delete(b);
        }
        if (curl.has(b)) curl.set(a, Math.max(curl.get(b), curl.get(a) || 0));
        if (loose.has(b) && !loose.has(a)) loose.set(a, loose.get(b));
    };
    // Spread of a footprint along its long and short way. A bar of length L has a spread of L / sqrt(12).
    const spread = (f) => {
        const mx = f.x / f.n, my = f.y / f.n;
        const xx = f.xx / f.n - mx * mx, yy = f.yy / f.n - my * my, xy = f.xy / f.n - mx * my;
        const mid = (xx + yy) / 2, off = Math.hypot((xx - yy) / 2, xy);
        const turn = Math.atan2(2 * xy, xx - yy) / 2;
        return { mx, my, long: Math.sqrt(mid + off), short: Math.sqrt(Math.max(mid - off, cell * cell / 12)), turn };
    };

    const firstZ = lines.reduce((z, l) => Math.min(z, l.z), Infinity);
    const heights = [...new Set(lines.map(l => l.z))].sort((a, b) => a - b);
    const thickness = new Map(heights.map((z, i) => [z, i ? z - heights[i - 1] : z]));
    const reach = Math.ceil(SIDE_HOLD / cell);

    /** Sideways distance to plastic that this height can rest on, 0 when it is right below. */
    const aside = (x, y, need) => {
        const here = at(x, y);
        if (top[here] >= need) return 0;
        const ci = here % nx, cj = (here - ci) / nx;
        let best = Infinity;
        for (let r = 1; r <= reach && best > (r - 1) * cell; r++) {
            for (let k = -r; k <= r; k++) {
                for (const [i, j] of [[ci + k, cj - r], [ci + k, cj + r], [ci - r, cj + k], [ci + r, cj + k]]) {
                    if (i < 0 || j < 0 || i >= nx || j >= ny || top[j * nx + i] < need) continue;
                    best = Math.min(best, Math.max(cell / 2, Math.hypot(i - ci, j - cj) * cell - cell / 2));
                }
            }
        }
        return best;
    };

    const sagged = { bridge: null, edge: null, air: null };
    const noteSag = (kind, drop, line, i, size) => {
        if (drop < 0.6) return; // less is a rough underside, not a failure
        const s = sagged[kind];
        if (!s) sagged[kind] = { kind, drop, size, layer: line.layer, at: i };
        else { s.drop = Math.max(s.drop, drop); s.size = Math.max(s.size, size); }
    };

    // Most of a print lies flat on the layer below. Those lines skip the drooping sums.
    const layFlat = (line, id, lh) => {
        const { z } = line, low = z - lh * 2.25;
        for (let i = line.from; i < line.to; i++) {
            const { from: a, to: b } = commands[i];
            const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.4));
            for (let k = 0; k <= steps; k++) {
                const c = at(a.x + (b.x - a.x) * k / steps, a.y + (b.y - a.y) * k / steps);
                if (newTop[c] >= 0 ? newTop[c] < z - 0.02 : top[c] <= low + lh * 0.001 || !owner[c]) return false;
            }
        }
        let under = 0, beside = 0;
        for (let i = line.from; i < line.to; i++) {
            const { from: a, to: b } = commands[i];
            const len = Math.hypot(b.x - a.x, b.y - a.y);
            if (!len) continue;
            const steps = Math.ceil(len / cell * 1.1), sx = -(b.y - a.y) / len * 0.15, sy = (b.x - a.x) / len * 0.15;
            for (let s = 0; s <= steps; s++) {
                const x = a.x + (b.x - a.x) * s / steps, y = a.y + (b.y - a.y) * s / steps;
                for (let w = -2; w <= 2; w++) {
                    const c = at(x + sx * w, y + sy * w), o = newOwner[c];
                    if (o && o !== beside && o !== id + 1) { join(o - 1, id); beside = o; }
                    if (!w && owner[c] !== under) { under = owner[c]; if (under) join(under - 1, id); }
                    if (w < -1 || w > 1) continue;
                    if (newTop[c] < 0) touched.push(c);
                    if (z > newTop[c]) { newTop[c] = z; newOwner[c] = id + 1; }
                }
            }
        }
        return true;
    };

    const layLine = (line, id) => {
        const { z } = line, lh = thickness.get(z), onPlate = z === firstZ;
        if (!onPlate && layFlat(line, id, lh)) return find(id);
        // A line laid on something is pressed flat. One in the air stays round, and so stands taller:
        // that is how the layers above a sagging one catch up.
        const round = 2 * Math.sqrt(0.4 * lh / Math.PI) - lh;
        const pts = [];
        let along = 0;
        for (let i = line.from; i < line.to; i++) {
            const { from: a, to: b } = commands[i];
            const len = Math.hypot(b.x - a.x, b.y - a.y);
            const steps = Math.max(1, Math.ceil(len / 0.4));
            for (let k = i === line.from ? 0 : 1; k <= steps; k++) {
                const t = k / steps;
                pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, s: along + len * t, i, drop: 0, off: 0, gap: 0 });
            }
            along += len;
        }
        if (!onPlate) {
            for (const p of pts) {
                const c = at(p.x, p.y);
                p.gap = Math.max(0, z - lh - top[c]);
                if (newTop[c] >= 0) { p.rest = z - newTop[c]; continue; } // crosses a line just laid, and lies on that
                // Columns stop one layer short of the part, so that they snap off
                p.off = p.gap < lh * 1.25 ? 0 : aside(p.x, p.y, z - lh * 2.25);
            }
            for (let i = 0; i < pts.length;) {
                if (pts[i].off <= 0.2) {
                    pts[i].drop = pts[i].rest !== undefined ? pts[i].rest : Math.min(pts[i].off, Math.max(0, pts[i].gap - round));
                    i++;
                    continue;
                }
                let j = i;
                while (j < pts.length && pts[j].off > 0.2) j++;
                const a = pts[i - 1], b = pts[j];
                const span = a && b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
                const bridge = a && b && span > (b.s - a.s) * 0.9;
                for (let k = i; k < j; k++) {
                    const p = pts[k];
                    let own = Infinity, kind = 'air', size = 0;
                    if (bridge) {
                        const t = (p.s - a.s) / (b.s - a.s), over = Math.max(0, span - CLEAN_BRIDGE);
                        own = 4 * t * (1 - t) * Math.min(BRIDGE_SAG * over * over * stuff.sag, span * 0.05);
                        kind = 'bridge';
                        size = span;
                    } else if (a || b) {
                        const s = Math.min(a ? p.s - a.s : Infinity, b ? b.s - p.s : Infinity);
                        own = 0.25 * Math.pow(s, 1.5) * stuff.sag;
                        kind = 'edge';
                        size = s;
                    }
                    if (p.off < SIDE_HOLD && p.off * stuff.sag < own) { own = p.off * stuff.sag; kind = 'edge'; size = p.off; }
                    p.drop = Math.min(own, Math.max(0, p.gap - round));
                    if (line.part === 'wall' || line.part === 'solid') noteSag(kind, p.drop, line, p.i, size);
                }
                i = j;
            }
        }

        let part = id;
        for (const p of pts) {
            const c = at(p.x, p.y);
            // Lines side by side fuse; a brim ring is a line's width from the next
            for (const [dx, dy] of [[0, 0], [0.3, 0], [-0.3, 0], [0, 0.3], [0, -0.3]]) {
                const o = newOwner[at(p.x + dx, p.y + dy)];
                if (o) join(o - 1, id);
            }
            if (!onPlate && owner[c] && p.gap - p.drop < lh * 1.25) join(owner[c] - 1, id);
            if (p.off > 0.1 && p.off < SIDE_HOLD && p.gap > 1) curl.set(find(id), z);
        }
        part = find(id);

        const stamp = (x, y, drop) => {
            const c = at(x, y);
            if (newTop[c] < 0) {
                touched.push(c);
                if (onPlate) {
                    const f = foot.get(find(id)) || newFoot();
                    f.n++; f.x += x; f.y += y; f.xx += x * x; f.yy += y * y; f.xy += x * y;
                    if (line.part === 'brim') f.brim = true;
                    foot.set(find(id), f);
                }
            }
            if (z - drop > newTop[c]) { newTop[c] = z - drop; newOwner[c] = id + 1; }
        };
        for (let k = 1; k < pts.length; k++) {
            const a = pts[k - 1], b = pts[k], len = Math.hypot(b.x - a.x, b.y - a.y);
            if (!len) continue;
            const steps = Math.ceil(len / cell * 1.1), sx = -(b.y - a.y) / len, sy = (b.x - a.x) / len;
            for (let s = 0; s <= steps; s++) {
                const t = s / steps, x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t, drop = a.drop + (b.drop - a.drop) * t;
                for (let w = -0.15; w < 0.2; w += 0.15) stamp(x + sx * w, y + sy * w, drop);
            }
        }

        if (pts.some(p => p.drop > 0.02)) {
            let k = 0;
            for (let i = line.from; i < line.to; i++) {
                const drawn = k ? [pts[k - 1]] : [];
                while (k < pts.length && pts[k].i === i) drawn.push(pts[k++]);
                if (drawn.some(p => p.drop > 0.02)) commands[i].drawn = drawn.map(p => ({ x: p.x, y: p.y, z: z - p.drop }));
            }
        }
        return part;
    };

    const endLayer = () => {
        for (const c of touched) {
            top[c] = Math.max(top[c], newTop[c]);
            owner[c] = newOwner[c];
            newTop[c] = -1;
            newOwner[c] = 0;
        }
        touched = [];
    };

    const findWarps = () => {
        if (!stuff.warp) return;
        // Air at 50 C is the usual advice for ABS and what a closed box reaches; an open one is a room.
        const pull = (105 - (enclosed ? 50 : 25)) / (105 - 75);
        for (const [id, f] of foot) {
            // The brim holds the part down and is not part of its length
            const cells = [];
            for (let c = 0; c < owner.length; c++) {
                if (owner[c] && find(owner[c] - 1) === id && lines[owner[c] - 1].part !== 'brim') cells.push(c);
            }
            if (!cells.length) continue;
            const g = newFoot();
            const spot = c => [(c % nx + 0.5) * cell + box.x0 - 2, (Math.floor(c / nx) + 0.5) * cell + box.y0 - 2];
            for (const c of cells) {
                const [x, y] = spot(c);
                g.n++; g.x += x; g.y += y; g.xx += x * x; g.yy += y * y; g.xy += x * y;
            }
            const { mx, my, long, turn } = spread(g);
            const ux = Math.cos(turn), uy = Math.sin(turn);
            let far = 0, halfLong = 0, halfShort = 0;
            for (const c of cells) {
                const [x, y] = spot(c), dx = x - mx, dy = y - my;
                far = Math.max(far, Math.hypot(dx, dy));
                halfLong = Math.max(halfLong, Math.abs(dx * ux + dy * uy) + 0.5);
                halfShort = Math.max(halfShort, Math.abs(dy * ux - dx * uy) + 0.5);
            }
            const length = long * Math.sqrt(12);
            // Round parts have no corner to pull at; half is our estimate
            const corners = g.n * cell * cell / (Math.PI * far * far) > 0.85 ? 0.5 : 1;
            const lift = Math.min(3, (measuredWarp(length) * pull - CORNER_HOLD * (f.brim ? 2 : 1)) * corners);
            if (lift > 0.05) warps.push({ kind: 'warp', id, x: mx, y: my, ux, uy, halfLong, halfShort, far, lift, length, brim: f.brim, enclosed });
        }
    };

    const comeLoose = (line, id) => {
        const f = foot.get(id);
        if (!f || f.n * cell * cell < 0.5 || loose.has(id) || line.part === 'support') return;
        const s = spread(f), area = f.n * cell * cell;
        // Pushing sideways on the top of a tower peels up one edge of its foot. What resists that
        // is the foot's section modulus, area times half width over three for a plain rectangle.
        const stiffness = area * s.short / Math.sqrt(3);
        const struck = line.z - (curl.has(id) ? curl.get(id) : -Infinity) < 3;
        const limit = GRIP * stiffness / (struck ? 2 : 1);
        if (line.z <= limit) return;
        const half = s.short * Math.sqrt(3);
        const members = new Uint8Array(line.from);
        for (let i = 0; i < lines.length && lines[i].from < line.from; i++) {
            if (find(i) === id) members.fill(1, lines[i].from, lines[i].to);
        }
        const event = { kind: 'loose', at: line.from, layer: line.layer, z: line.z, width: half * 2, area, struck, brim: f.brim, members };
        topple(commands, event, { x: s.mx, y: s.my, turn: s.turn + Math.PI / 2, even: s.long < s.short * 1.1 }, events.filter(e => e.kind === 'loose'));
        loose.set(id, event);
        events.push(event);
    };

    const tangled = [];
    let z = firstZ;
    lines.forEach((line, id) => {
        if (line.z !== z) {
            endLayer();
            if (z === firstZ) findWarps();
            z = line.z;
        }
        const part = layLine(line, id);
        if (line.z !== firstZ) comeLoose(line, part);
        if (loose.has(find(id))) tangled.push([line, loose.get(find(id))]);
    });
    if (heights.length === 1) { endLayer(); findWarps(); }

    tangle(commands, tangled);
    for (const s of Object.values(sagged)) {
        // Nothing to say about a part that had already come loose
        if (s && !tangled.some(([l]) => s.at >= l.from && s.at < l.to)) {
            events.push(s);
        }
    }
    for (const w of warps) {
        const mine = lines.filter((_, i) => find(i) === find(w.id));
        w.top = Math.max(...mine.map(l => l.z));
        const shows = mine.find(l => l.z >= Math.min(WARP_HEIGHT, w.top) - 1e-6);
        w.at = shows.from;
        w.layer = shows.layer;
        delete w.id;
    }
    return { events, warps };
}

/** Heights over the whole plate, a millimeter to the cell. */
class PlateMap {
    constructor() { this.z = new Float32Array(300 * 300); }
    cell(x, y) {
        const i = Math.floor(x + 150), j = Math.floor(y + 150);
        return i < 0 || j < 0 || i > 299 || j > 299 ? -1 : j * 300 + i;
    }
    get(x, y) { const c = this.cell(x, y); return c < 0 ? 0 : this.z[c]; }
    raise(x, y, z) { const c = this.cell(x, y); if (c >= 0 && z > this.z[c]) this.z[c] = z; }
    /** Adds this much loose plastic, in cubic mm, to a patch 5 mm across. */
    heap(x, y, volume) {
        for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) {
            const c = this.cell(x + i, y + j);
            if (c >= 0) this.z[c] += volume / 25;
        }
    }
    /** Fills gaps up to 6 mm wide. A loose strand lies across the holes between infill lines. */
    close() {
        for (const pick of [Math.max, Math.min]) for (const along of [1, 300]) {
            const from = this.z.slice(), n = 300;
            for (let c = 0; c < from.length; c++) {
                const i = along === 1 ? c % n : Math.floor(c / n);
                let v = from[c];
                for (let k = Math.max(-3, -i); k <= Math.min(3, n - 1 - i); k++) v = pick(v, from[c + k * along]);
                this.z[c] = v;
            }
        }
    }
}

function minMax(list) {
    return list.reduce(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [Infinity, -Infinity]);
}

/** Where a point of a part ends up when the part tips over the edge of its foot. */
function tipPoint({ px, py, dx, dy, angle, slide, up }, x, y, z) {
    const u = (x - px) * dx + (y - py) * dy, c = Math.cos(angle), s = Math.sin(angle);
    const out = u * c + z * s - u + slide;
    return { x: x + dx * out, y: y + dy * out, z: z * c - u * s + up };
}

/** Falls about the narrow way of its foot, to the side with more room, until something stops it. */
function topple(commands, event, foot, before) {
    const map = event.ground = new PlateMap(), own = [];
    for (let i = 0; i < event.members.length; i++) {
        const c = commands[i];
        if (!c.extruding) continue;
        const steps = Math.max(1, Math.ceil(Math.hypot(c.to.x - c.from.x, c.to.y - c.from.y)));
        const gone = before.find(e => e.members[i]);
        for (let k = 0; k <= steps; k++) {
            const p = { x: c.from.x + (c.to.x - c.from.x) * k / steps, y: c.from.y + (c.to.y - c.from.y) * k / steps, z: c.to.z };
            if (event.members[i]) {
                own.push(p);
                if (c.drawn && !k) own.push(...c.drawn);
                continue;
            }
            const q = gone ? tipPoint(gone.tip, p.x, p.y, p.z) : p;
            map.raise(q.x, q.y, q.z);
        }
    }
    const every = Math.ceil(own.length / 4000);
    const some = own.filter((_, i) => i % every === 0);
    const fits = tip => some.every(p => { const q = tipPoint(tip, p.x, p.y, p.z); return q.z >= map.get(q.x, q.y) - 0.3; });
    const floor = own.reduce((z, p) => Math.min(z, p.z), Infinity);
    const sole = own.filter(p => p.z <= floor + 0.05);
    // A square or round foot has no narrow way, so any side will do
    const turns = foot.even ? Array.from({ length: 24 }, (_, i) => i * Math.PI / 12) : [foot.turn, foot.turn + Math.PI];
    const ways = turns.map(turn => {
        const dx = Math.cos(turn), dy = Math.sin(turn);
        const edge = Math.max(...sole.map(p => (p.x - foot.x) * dx + (p.y - foot.y) * dy)) + 0.2;
        const tip = { px: foot.x + dx * edge, py: foot.y + dy * edge, dx, dy, edge, angle: 0, slide: 0, up: 0 };
        for (let a = 2; a <= 90; a += 2) {
            if (!fits({ ...tip, angle: a * Math.PI / 180 })) break;
            tip.angle = a * Math.PI / 180;
        }
        return tip;
    });
    const inward = t => t.dx * foot.x + t.dy * foot.y < 0;
    // It goes over only if that leaves its weight lower, and without lifting it far on the way.
    // Half a ball is bottom heavy: it rocks and settles again, and the nozzle shoves it aside.
    const mass = ['x', 'y', 'z'].map(k => own.reduce((t, p) => t + p[k], 0) / own.length);
    const goesOver = t => {
        const high = angle => tipPoint({ ...t, angle }, ...mass).z;
        let most = 0;
        for (let a = 0; a <= t.angle; a += 0.02) most = Math.max(most, high(a));
        return high(t.angle) < mass[2] - 0.5 && most < mass[2] * 1.15;
    };
    const over = ways.filter(goesOver);
    let tip;
    if (over.length) {
        over.sort((a, b) => b.angle - a.angle || Math.round((a.edge - b.edge) * 10) || inward(b) - inward(a));
        tip = over[0];
        // A loose tower has nothing holding its foot, so the foot skids back as the top goes over and
        // it lands across the spot it stood on. With no grip at all that would be half its height; 0.4 is
        // our estimate. Hinged on the spot, its foot lay in the loose plastic and looked unraveled.
        const tall = own.reduce((z, p) => Math.max(z, p.z), 0);
        if (tip.angle > 1.4 && tall > tip.edge * 4) {
            for (let back = 1; back <= tall * 0.4 && fits({ ...tip, slide: -back }); back++) tip.slide = -back;
        }
    } else {
        for (const t of ways) {
            t.angle = 0;
            const along = own.map(p => (p.x - foot.x) * t.dx + (p.y - foot.y) * t.dy);
            // Out from under the nozzle, or as far as there is room
            const clear = Math.max(...minMax(along).map(Math.abs)) * 2 + 4;
            const onPlate = slide => some.every(p => Math.abs(p.x + t.dx * slide) < 108 && Math.abs(p.y + t.dy * slide) < 108);
            while (t.slide < clear && onPlate(t.slide + 1) && fits({ ...t, slide: t.slide + 1 })) t.slide++;
            t.room = t.slide / clear;
        }
        ways.sort((a, b) => Math.round((b.room - a.room) * 20) || a.slide - b.slide || inward(b) - inward(a));
        tip = ways[0];
    }
    event.tip = tip;
    event.fell = over.length > 0;
    // Wider up top than at the foot: supports would have held it
    const reach = own.reduce((r, p) => Math.max(r, Math.hypot(p.x - foot.x, p.y - foot.y)), 0);
    event.topHeavy = reach > tip.edge * 2;
    for (const p of own) tip.up = Math.max(tip.up, 0.2 - tipPoint({ ...tip, up: 0 }, p.x, p.y, p.z).z);
    for (const p of own) { const q = tipPoint(tip, p.x, p.y, p.z); map.raise(q.x, q.y, q.z); }
    map.close();
}

/**
 * Plastic for a part that is no longer there. The printer does not know, so the line keeps
 * coming and curls up on whatever is below. As a loose round strand it is shorter than the line
 * it should have been, and a pile of it is mostly air. The end wanders in curls under the nozzle,
 * a short step at a time, and turns back at a high edge; a few times it goes over and hangs down.
 */
function tangle(commands, lines) {
    const lengthOf = i => Math.hypot(commands[i].to.x - commands[i].from.x, commands[i].to.y - commands[i].from.y) * 0.64;
    let total = 0;
    for (const [l, e] of lines) for (let i = l.from; i < l.to; i++) { total += lengthOf(i); e.strandLength = (e.strandLength || 0) + lengthOf(i); }
    const step = Math.max(2, total / 40000);
    // The same print fails the same way each time
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const turns = [0, 0.4, -0.4, 0.8, -0.8, 1.2, -1.2, 1.8, -1.8, 2.5, -2.5, Math.PI];
    for (const [line, e] of lines) {
        const start = commands[line.from].from;
        const s = e.strand || (e.strand = { x: start.x, y: start.y, heading: 0, way: 1, r: 5, left: 0, laid: 0, high: 0.5, last: null });
        for (let i = line.from; i < line.to; i++) {
            const { to: b } = commands[i];
            if (!s.last) s.last = { x: s.x, y: s.y, z: Math.min(b.z, e.ground.get(s.x, s.y) + 0.4) };
            const drawn = [s.last];
            const lay = (x, y, z) => { s.last = { x, y, z: Math.max(0.2, Math.min(b.z, z)) }; drawn.push(s.last); };
            s.left += lengthOf(i);
            while (s.left >= step) {
                s.left -= step;
                s.laid += step;
                const k = 1 - Math.exp(-step / 40), { x, y, z } = s.last;
                s.x += (b.x - s.x) * k;
                s.y += (b.y - s.y) * k;
                s.r = Math.min(11, Math.max(2, s.r + (rnd() - 0.5) * 2.4));
                const out = Math.hypot(s.x - x, s.y - y);
                const toMiddle = Math.sin(Math.atan2(s.y - y, s.x - x) - s.heading);
                // The pile spreads as it grows, about half as high as it is wide to one side
                const reach = Math.max(8, Math.cbrt(s.laid * 0.126 / LOOSE_FILL / 0.52) * 0.9);
                // Now and then it buckles and curls the other way; far out, always back to the middle
                if (out > reach ? s.way * toMiddle < 0 : rnd() < step / 45) s.way = -s.way;
                s.heading += s.way * step / (out > reach ? Math.min(s.r, 6) : s.r);
                s.high = Math.min(1, Math.max(0.05, s.high + (rnd() - 0.5) * 0.5));
                const here = e.ground.get(x, y);
                const go = turns.map(t => {
                    const heading = s.heading + t * s.way, nx = x + Math.cos(heading) * step, ny = y + Math.sin(heading) * step;
                    return { heading, x: nx, y: ny, ground: e.ground.get(nx, ny) };
                }).filter(p => Math.abs(p.x) < 109 && Math.abs(p.y) < 109 && p.ground < b.z);
                const level = p => Math.abs(p.ground - here) < 4 || Math.max(p.ground, here) < 10;
                const hangs = rnd() < step * 6 / e.strandLength && go.find(p => !level(p));
                const next = hangs || go.find(level) || go[0];
                if (!next) continue;
                s.heading = next.heading;
                e.ground.heap(next.x, next.y, step * 0.126 / LOOSE_FILL);
                const nz = next.ground + 0.2 + 1.5 * s.high;
                if (level(next)) {
                    if (nz > z + 2) lay(x, y, nz); // up the side before going over
                    lay(next.x, next.y, Math.max(nz, z - step));
                    continue;
                }
                const wall = next.ground > here ? { x, y } : next, drop = nz - z;
                for (const part of [0.1, 0.4, 0.7, 0.95]) lay(wall.x + (rnd() - 0.5) * 0.4, wall.y + (rnd() - 0.5) * 0.4, z + drop * part);
                lay(next.x, next.y, nz);
                s.left -= Math.abs(drop);
            }
            commands[i].drawn = drawn;
            commands[i].loose = true;
        }
    }
    for (const [, e] of lines) { delete e.ground; delete e.strand; delete e.strandLength; }
}
