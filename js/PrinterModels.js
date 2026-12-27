/**
 * The printer around the plate: four real machine layouts, built from boxes and cylinders.
 *
 * The plate and the plastic on it never move in the scene. The slicer, the drag handles and
 * picking all work in plate coordinates, and finished layers are frozen meshes. So where a real
 * machine moves its plate, the room (frame, desk and camera) moves the other way, which looks the
 * same through a camera that rides along.
 *
 * Scene axes: x right, y up, z toward the back. One unit is a millimeter.
 */
const PRINTER_STYLES = {
    frame: {
        name: 'Open frame',
        about: 'The plate slides front to back. The head slides left and right on a bar that climbs.',
        build: buildOpenFrame,
        park: { x: -98, z: 0 },
        present: 80,
        view: { alpha: -1.98, beta: 1.2, radius: 960, target: [10, 190, 0] }
    },
    cube: {
        name: 'Enclosed',
        about: 'The head does all the sideways moving. The plate only goes down, one layer at a time.',
        build: buildEnclosed,
        park: { x: -98, z: 92 },
        view: { alpha: -1.98, beta: 1.3, radius: 790, target: [15, -75, 0] }
    },
    delta: {
        name: 'Delta',
        about: 'The plate never moves. Three pairs of arms slide up and down to carry the head.',
        build: buildDelta,
        park: { x: 0, z: 0 },
        aside: { x: -78, z: 62 }, // it parks high over the middle, which would hide a time-lapse
        view: { alpha: -1.85, beta: 1.32, radius: 1180, target: [0, 285, 0] }
    },
    arm: {
        name: 'One arm',
        about: 'A small desk printer. The plate slides, and one post holds the arm the head rides on.',
        build: buildOneArm,
        park: { x: 88, z: 0 },
        present: 80,
        view: { alpha: -1.2, beta: 1.2, radius: 820, target: [10, 135, 0] }
    }
};
const DEFAULT_PRINTER = 'frame';

// Quicker than playback asks for at real speed, so there the nozzle sits right on the line being
// drawn. Faster playback eases the sideways moves as well, see step().
const PRINT_RATE = 700;
const PARK_RATE = 260;

class PrinterBody {
    constructor(scene, styleId, filament) {
        this.scene = scene;
        this.id = PRINTER_STYLES[styleId] ? styleId : DEFAULT_PRINTER;
        this.style = PRINTER_STYLES[this.id];
        this.room = new BABYLON.TransformNode('printerRoom', scene);
        // The camera hangs off the room, so hiding the printer hides this node and not the room.
        this.stage = this.node(this.room);
        this.bed = new BABYLON.TransformNode('printerBed', scene);
        this.head = null;
        this.materials = {};
        this.textures = [];
        this.meshes = [];
        this.fans = [];
        this.arms = [];
        this.pos = new BABYLON.Vector3(this.style.park.x, 110, this.style.park.z);
        this.target = this.pos.clone();
        this.rate = PARK_RATE;
        this.smooth = 0;               // seconds the head takes to settle sideways; 0 follows exactly
        this.eased = this.pos.clone();
        this.makeMaterials(filament);

        const parts = this.style.build(this);
        this.move = parts.move;
        this.spoolExit = parts.spoolExit;
        this.headTop = parts.headTop;
        this.place();
    }

    node(parent, x = 0, y = 0, z = 0) {
        const n = new BABYLON.TransformNode('printerPart', this.scene);
        n.parent = parent;
        n.position.set(x, y, z);
        return n;
    }

    makeMaterials(filament) {
        const make = (key, hex, shine, power = 32) => {
            const m = new BABYLON.StandardMaterial('printer_' + key, this.scene);
            m.diffuseColor = BABYLON.Color3.FromHexString(hex);
            m.specularColor = new BABYLON.Color3(shine, shine, shine);
            m.specularPower = power;
            this.materials[key] = m;
            return m;
        };
        make('dark', '#3b3e46', 0.25);
        make('black', '#1d1f24', 0.12);
        make('metal', '#aeb4be', 0.6, 48);
        make('white', '#e4e7ec', 0.25);
        make('red', '#c8413a', 0.2);
        make('blue', '#2f6fd6', 0.25);
        make('teal', '#2aa79b', 0.25);
        make('brass', '#c99a3f', 0.6, 48);
        make('belt', '#15161a', 0);
        make('filament', '#ffffff', 0.3);
        make('hot', '#b34d4d', 0.3).emissiveColor = new BABYLON.Color3(0.2, 0.1, 0.1);
        make('lamp', '#ffffff', 0).emissiveColor = new BABYLON.Color3(0.9, 0.95, 1);
        const glass = make('glass', '#9fc4e8', 0.7, 90);
        glass.alpha = 0.1;
        glass.backFaceCulling = false;
        this.setFilament(filament);
    }

    setFilament(color) {
        const m = this.materials.filament;
        m.diffuseColor = color.clone();
        m.emissiveColor = color.scale(0.25);
    }

    canvasTexture(w, h, draw) {
        const t = new BABYLON.DynamicTexture('printerCanvas', { width: w, height: h }, this.scene, true);
        draw(t.getContext());
        t.update();
        this.textures.push(t);
        return t;
    }

    keep(mesh, material, parent) {
        mesh.material = material;
        mesh.parent = parent;
        mesh.isPickable = false;
        this.meshes.push(mesh);
        return mesh;
    }

    /** The surface the print sits on, with a line every 10 mm. */
    plateTop(size, round) {
        const px = 1024;
        const tex = this.canvasTexture(px, px, (c) => {
            c.fillStyle = '#5a5e67';
            c.fillRect(0, 0, px, px);
            const mm = px / size;
            for (let i = -Math.floor(size / 20); i <= size / 20; i++) {
                const p = px / 2 + i * 10 * mm;
                c.fillStyle = i % 5 === 0 ? '#8b909b' : '#6d727c';
                const w = i % 5 === 0 ? 2.5 : 1.5;
                c.fillRect(p - w / 2, 0, w, px);
                c.fillRect(0, p - w / 2, px, w);
            }
        });
        tex.anisotropicFilteringLevel = 8;
        const mat = new BABYLON.StandardMaterial('printer_plate', this.scene);
        mat.diffuseTexture = tex;
        mat.specularColor = new BABYLON.Color3(0.08, 0.08, 0.08);
        this.materials.plate = mat;
        let top;
        if (round) {
            top = BABYLON.MeshBuilder.CreateDisc('plateTop', { radius: size / 2, tessellation: 64 }, this.scene);
            top.rotation.x = Math.PI / 2;
        } else {
            top = BABYLON.MeshBuilder.CreateGround('plateTop', { width: size, height: size }, this.scene);
        }
        this.keep(top, mat, this.bed);
    }

    /** A bench with a pool of light and the machine's shadow painted on it. */
    desk(y, w, d) {
        const px = 512, size = 2200;
        const tex = this.canvasTexture(px, px, (c) => {
            const g = c.createRadialGradient(px / 2, px / 2, 20, px / 2, px / 2, px / 2);
            g.addColorStop(0, '#454a54');
            g.addColorStop(0.45, '#262a31');
            g.addColorStop(1, '#131417');
            c.fillStyle = g;
            c.fillRect(0, 0, px, px);
            const s = px / size;
            c.shadowColor = 'rgba(0,0,0,0.9)';
            c.shadowBlur = 14;
            c.fillStyle = 'rgba(8,9,11,0.75)';
            c.fillRect(px / 2 - w * s / 2, px / 2 - d * s / 2, w * s, d * s);
        });
        const mat = new BABYLON.StandardMaterial('printer_desk', this.scene);
        mat.disableLighting = true;
        mat.emissiveTexture = tex;
        this.materials.desk = mat;
        const top = BABYLON.MeshBuilder.CreateDisc('desk', { radius: size / 2, tessellation: 48 }, this.scene);
        top.rotation.x = Math.PI / 2;
        top.position.y = y;
        this.deskTop = this.keep(top, mat, this.stage);
    }

    /** The printer's own display. Its text comes from showStatus. */
    screen(parent, x, y, z, w, h, tilt) {
        const holder = this.node(parent, x, y, z);
        holder.rotation.x = tilt;
        const b = new PartBuilder(this, holder);
        b.slab('black', w + 12, h + 12, 10, 0, 0, 5, 4, 'z');
        b.done();
        this.display = this.canvasTexture(320, 200, () => {});
        const mat = new BABYLON.StandardMaterial('printer_screen', this.scene);
        mat.disableLighting = true;
        mat.emissiveTexture = this.display;
        this.materials.screen = mat;
        const face = BABYLON.MeshBuilder.CreatePlane('printerScreen', { width: w, height: h }, this.scene);
        face.position.z = -0.4;
        this.keep(face, mat, holder);
        this.showStatus({ state: 'Ready', hot: 20, bed: 20, percent: 0 });
    }

    showStatus(s) {
        const key = `${s.state}|${s.hot}|${s.bed}|${Math.round(s.percent)}`;
        if (!this.display || key === this._shown) return;
        this._shown = key;
        const c = this.display.getContext();
        c.fillStyle = '#0d1626';
        c.fillRect(0, 0, 320, 200);
        c.textBaseline = 'alphabetic';
        c.fillStyle = '#8fb8ff';
        c.font = 'bold 34px sans-serif';
        c.fillText(s.state, 18, 46);
        c.fillStyle = '#ffffff';
        c.font = '28px sans-serif';
        c.fillText(`Nozzle ${s.hot}\u00B0C`, 18, 92);
        c.fillText(`Bed ${s.bed}\u00B0C`, 18, 128);
        c.fillStyle = '#2a3a55';
        c.fillRect(18, 152, 284, 24);
        c.fillStyle = '#4d8dff';
        c.fillRect(18, 152, 284 * s.percent / 100, 24);
        this.display.update();
    }

    spool(parent, x, y, z, axis, r = 78) {
        const holder = this.node(parent, x, y, z);
        if (axis === 'x') holder.rotation.y = Math.PI / 2;
        if (axis === 'y') holder.rotation.x = Math.PI / 2;
        this.reel = this.node(holder);
        const b = new PartBuilder(this, this.reel);
        b.cyl('filament', r * 1.72, 44, 0, 0, 0, 'z', 32);
        for (const side of [-1, 1]) {
            b.cyl('dark', r * 2, 3, 0, 0, side * 24, 'z', 36);
            // Holes in the rim, so the reel can be seen to turn.
            for (let i = 0; i < 5; i++) {
                const a = i * Math.PI * 2 / 5;
                b.cyl('black', r * 0.42, 3.4, Math.cos(a) * r * 0.58, Math.sin(a) * r * 0.58, side * 24, 'z', 16);
            }
            b.cyl('metal', r * 0.5, 3.8, 0, 0, side * 24, 'z', 20);
        }
        b.done();
    }

    fan(b, x, y, z, size) {
        b.slab('black', size, size, 9, x, y, z, 3, 'z');
        b.cyl('belt', size * 0.9, 9.4, x, y, z, 'z', 24);
        const blades = this.node(b.node, x, y, z - 5);
        const k = new PartBuilder(this, blades);
        k.cyl('dark', size * 0.34, 1.6, 0, 0, 0, 'z', 16);
        for (let i = 0; i < 7; i++) {
            k.at(0, 0, 0, 0, 0, i * Math.PI * 2 / 7).box('dark', size * 0.24, size * 0.17, 0.6, size * 0.28, 0, 0);
        }
        k.done();
        this.fans.push(blades);
    }

    /** Where the nozzle should be, in plate coordinates. */
    aim(x, y, z, rate = PRINT_RATE) {
        this.target.set(x, y, z);
        this.rate = rate;
    }

    step(dt, busy) {
        if (busy) for (const f of this.fans) f.rotation.z -= dt * 22;
        const gap = BABYLON.Vector3.Distance(this.pos, this.target);
        if (gap < 1e-4) return;
        const reach = this.rate * Math.min(dt, 0.1);
        if (this.smooth) {
            // Hundreds of lines a second would throw the plate, and the picture with it, from side
            // to side every frame. Eased twice, because once still leaves a shiver. Height is exact,
            // or the nozzle would drag through the print.
            const k = 1 - Math.exp(-dt / this.smooth);
            for (const axis of ['x', 'z']) {
                this.eased[axis] += (this.target[axis] - this.eased[axis]) * k;
                this.pos[axis] += (this.eased[axis] - this.pos[axis]) * k;
            }
            const rise = this.target.y - this.pos.y;
            this.pos.y += Math.sign(rise) * Math.min(Math.abs(rise), reach);
        } else {
            if (gap <= reach) this.pos.copyFrom(this.target);
            else BABYLON.Vector3.LerpToRef(this.pos, this.target, reach / gap, this.pos);
            this.eased.copyFrom(this.pos);
        }
        if (busy && this.reel) this.reel.rotation.z += Math.min(gap, reach) * 0.002;
        this.place();
    }

    /**
     * Camera distance that gets the whole machine in the window. bottom is the share of the
     * height taken by the buttons laid over the view.
     */
    fitRadius(view, fov, aspect, bottom) {
        const { alpha, beta } = view;
        const back = new BABYLON.Vector3(Math.cos(alpha) * Math.sin(beta), Math.cos(beta), Math.sin(alpha) * Math.sin(beta));
        const right = BABYLON.Vector3.Cross(back, BABYLON.Vector3.Up()).normalize();
        const up = BABYLON.Vector3.Cross(right, back).normalize();
        const t = Math.tan(fov / 2) * 0.96;
        const origin = this.room.position.add(view.target);
        let radius = 0;
        for (const mesh of this.stage.getChildMeshes()) {
            if (mesh === this.line || mesh === this.deskTop) continue;
            mesh.computeWorldMatrix(true);
            for (const corner of mesh.getBoundingInfo().boundingBox.vectorsWorld) {
                const p = corner.subtract(origin);
                const y = BABYLON.Vector3.Dot(p, up);
                const wide = Math.abs(BABYLON.Vector3.Dot(p, right)) / (t * aspect);
                const tall = y > 0 ? y / t : -y / (t * (1 - 2 * bottom));
                radius = Math.max(radius, BABYLON.Vector3.Dot(p, back) + Math.max(wide, tall));
            }
        }
        return radius;
    }

    /** How far the room is shifted when the nozzle is at p. */
    roomAt(p) {
        if (this.id === 'cube') return new BABYLON.Vector3(0, p.y, 0);
        if (this.id === 'delta') return BABYLON.Vector3.Zero();
        return new BABYLON.Vector3(0, 0, p.z);
    }

    place() {
        this.room.position.copyFrom(this.roomAt(this.pos));
        this.move(this.pos);
        const end = this.pos.subtract(this.room.position);
        end.y += this.headTop;
        this.drawFilament(this.spoolExit, end);
    }

    drawFilament(from, to) {
        const lift = 45 + BABYLON.Vector3.Distance(from, to) * 0.25;
        // Comes off the reel straight down, clear of the rim, before it heads for the nozzle.
        const c1 = from.add(new BABYLON.Vector3(0, this.id === 'cube' ? 20 : -90, 0));
        // Inside a closed box the line has no room to loop above the head.
        const c2 = to.add(new BABYLON.Vector3(0, this.id === 'cube' ? 25 : lift, 0));
        const path = [];
        for (let i = 0; i <= 14; i++) {
            const t = i / 14, u = 1 - t;
            path.push(from.scale(u * u * u).add(c1.scale(3 * u * u * t)).add(c2.scale(3 * u * t * t)).add(to.scale(t * t * t)));
        }
        if (this.line) {
            BABYLON.MeshBuilder.CreateTube('filamentLine', { path, instance: this.line });
        } else {
            const tube = BABYLON.MeshBuilder.CreateTube('filamentLine', { path, radius: 1.2, tessellation: 6, updatable: true }, this.scene);
            tube.alwaysSelectAsActiveMesh = true;
            this.line = this.keep(tube, this.materials.filament, this.stage);
        }
    }

    dispose() {
        this.room.dispose();
        this.bed.dispose();
        for (const m of Object.values(this.materials)) m.dispose();
        for (const t of this.textures) t.dispose();
    }
}

/**
 * Collects parts into one mesh per material for one moving group, so a printer of a few hundred
 * parts costs a few dozen draw calls.
 */
class PartBuilder {
    constructor(body, node, matrix = BABYLON.Matrix.Identity(), buckets = {}) {
        this.body = body;
        this.node = node;
        this.matrix = matrix;
        this.buckets = buckets;
    }

    /** The same group, building in a turned and shifted frame. */
    at(x, y, z, rx = 0, ry = 0, rz = 0) {
        const m = BABYLON.Matrix.RotationYawPitchRoll(ry, rx, rz).multiply(BABYLON.Matrix.Translation(x, y, z));
        return new PartBuilder(this.body, this.node, m.multiply(this.matrix), this.buckets);
    }

    put(mat, data, x, y, z) {
        data.transform(BABYLON.Matrix.Translation(x, y, z).multiply(this.matrix));
        const b = this.buckets[mat] || (this.buckets[mat] = { positions: [], normals: [], indices: [] });
        const base = b.positions.length / 3;
        for (const v of data.positions) b.positions.push(v);
        for (const v of data.normals) b.normals.push(v);
        for (const i of data.indices) b.indices.push(base + i);
    }

    box(mat, w, h, d, x, y, z) {
        this.put(mat, BABYLON.VertexData.CreateBox({ width: w, height: h, depth: d }), x, y, z);
    }

    /** axis is the direction the cylinder points; d2 makes it a cone, wide end first. */
    cyl(mat, d, len, x, y, z, axis = 'y', sides = 20, d2 = d) {
        const data = BABYLON.VertexData.CreateCylinder({ height: len, diameterTop: d, diameterBottom: d2, tessellation: sides });
        if (axis === 'x') data.transform(BABYLON.Matrix.RotationZ(Math.PI / 2));
        if (axis === 'z') data.transform(BABYLON.Matrix.RotationX(Math.PI / 2));
        this.put(mat, data, x, y, z);
    }

    /** A box with rounded corners around axis and a small bevel on both ends. */
    slab(mat, w, h, d, x, y, z, r = 4, axis = 'y') {
        const [U, V, L] = axis === 'z' ? [w, h, d] : axis === 'x' ? [h, d, w] : [d, w, h];
        const bevel = Math.min(1.2, r, L / 4);
        const rim = [];
        for (let q = 0; q < 4; q++) {
            const cu = (q === 0 || q === 3 ? 1 : -1) * (U / 2 - r), cv = (q < 2 ? 1 : -1) * (V / 2 - r);
            for (let i = 0; i <= 4; i++) {
                const a = (q + i / 4) * Math.PI / 2;
                rim.push({ cu, cv, nu: Math.cos(a), nv: Math.sin(a) });
            }
        }
        const out = new BABYLON.VertexData();
        out.positions = []; out.normals = []; out.indices = [];
        const turn = (u, v, t) => axis === 'z' ? [u, v, t] : axis === 'x' ? [t, u, v] : [v, t, u];
        const add = (u, v, t, nu, nv, nt) => {
            out.positions.push(...turn(u, v, t));
            out.normals.push(...turn(nu, nv, nt));
            return out.positions.length / 3 - 1;
        };
        const n = rim.length;
        const band = (in0, t0, in1, t1, slope) => {
            const k = Math.sqrt(1 - slope * slope);
            const a = rim.map(p => add(p.cu + p.nu * (r - in0), p.cv + p.nv * (r - in0), t0, p.nu * k, p.nv * k, slope));
            const b = rim.map(p => add(p.cu + p.nu * (r - in1), p.cv + p.nv * (r - in1), t1, p.nu * k, p.nv * k, slope));
            for (let i = 0; i < n; i++) {
                const j = (i + 1) % n;
                out.indices.push(a[i], b[i], a[j], a[j], b[i], b[j]);
            }
        };
        const cap = (t, dir) => {
            const mid = add(0, 0, t, 0, 0, dir);
            const ring = rim.map(p => add(p.cu + p.nu * (r - bevel), p.cv + p.nv * (r - bevel), t, 0, 0, dir));
            for (let i = 0; i < n; i++) {
                const j = (i + 1) % n;
                out.indices.push(mid, ...(dir > 0 ? [ring[j], ring[i]] : [ring[i], ring[j]]));
            }
        };
        const e = L / 2;
        cap(-e, -1);
        band(bevel, -e, 0, -e + bevel, -Math.SQRT1_2);
        band(0, -e + bevel, 0, e - bevel, 0);
        band(0, e - bevel, bevel, e, Math.SQRT1_2);
        cap(e, 1);
        this.put(mat, out, x, y, z);
    }

    /** Slotted aluminum bar. */
    bar(mat, len, axis, x, y, z, s = 20) {
        const size = (l, a, b) => axis === 'x' ? [l, a, b] : axis === 'y' ? [a, l, b] : [a, b, l];
        this.slab(mat, ...size(len, s, s), x, y, z, 1.5, axis);
        this.box('black', ...size(len - 0.4, s + 0.5, s * 0.24), x, y, z);
        this.box('black', ...size(len - 0.4, s * 0.24, s + 0.5), x, y, z);
    }

    /** Stepper motor, shaft along axis. */
    motor(x, y, z, axis = 'y') {
        const size = (l, s) => axis === 'x' ? [l, s, s] : axis === 'y' ? [s, l, s] : [s, s, l];
        this.slab('metal', ...size(38, 42), x, y, z, 6, axis);
        this.slab('black', ...size(26, 43), x, y, z, 6, axis);
    }

    done() {
        for (const [mat, b] of Object.entries(this.buckets)) {
            const mesh = new BABYLON.Mesh('printer_' + mat, this.body.scene);
            const data = new BABYLON.VertexData();
            Object.assign(data, b);
            data.applyToMesh(mesh);
            this.body.keep(mesh, this.body.materials[mat], this.node);
            // Drawn after the print, so the plastic shows through it.
            if (mat === 'glass') mesh.renderingGroupId = 2;
        }
    }
}

// Every head is built around the nozzle tip at 0, 0, 0 and returns the height its filament goes in at.

function hotEnd(b) {
    b.cyl('hot', 6, 4, 0, 2, 0, 'y', 16, 1);
    b.cyl('brass', 8, 3, 0, 5.5, 0, 'y', 6);
    b.slab('hot', 18, 9, 20, 0, 11.5, 2, 1.5);
    b.cyl('metal', 5, 8, 0, 20, 0);
}

function openHead(body, node) {
    const b = new PartBuilder(body, node);
    hotEnd(b);
    b.cyl('metal', 10, 26, 0, 36, 0);
    for (let i = 0; i < 9; i++) b.cyl('metal', 23, 1.4, 0, 24.5 + i * 2.9, 0, 'y', 24);
    b.slab('red', 52, 62, 4, 0, 42, 13.5, 4, 'z');
    b.slab('black', 12, 34, 30, 22, 36, -2, 3, 'x');
    b.at(17, 15, -1, 0, 0, -0.45).slab('black', 6, 16, 13, 0, 0, 0, 2);
    b.motor(0, 80, 2, 'z');
    b.cyl('brass', 14, 4, 10, 80, -19, 'z', 18);
    b.slab('red', 30, 26, 8, 2, 70, -18, 4, 'z');
    body.fan(b, -4, 36, -17, 30);
    b.done();
    return 101;
}

function closedHead(body, node, color) {
    const b = new PartBuilder(body, node);
    hotEnd(b);
    b.slab(color, 50, 50, 38, 0, 48, -3, 9);
    b.slab('black', 40, 4, 30, 0, 21.5, -3, 6);
    // The cooling duct sits behind the nozzle, so the tip stays in view.
    b.at(0, 13, 15, 0.4).slab('black', 26, 14, 5, 0, 0, 0, 2);
    b.slab('black', 22, 6, 22, 0, 75, 0, 5);
    b.box('lamp', 28, 1.6, 0.6, 0, 27.5, -22);
    body.fan(b, 0, 49, -19, 32);
    b.done();
    return 77;
}

function buildOpenFrame(body) {
    body.desk(-68, 400, 470);
    const f = new PartBuilder(body, body.stage);
    for (const s of [-1, 1]) {
        f.bar('dark', 420, 'z', s * 152, -46, 0);
        f.bar('dark', 376, 'y', s * 152, 152, 28);
        f.bar('dark', 376, 'y', s * 152, 152, 48);
        f.cyl('metal', 8, 330, s * 126, 150, 28);
        f.motor(s * 126, -40, 28);
        f.cyl('black', 14, 14, s * 126, -12, 28);
        f.bar('dark', 284, 'x', 0, -46, s * 200);
        f.bar('dark', 400, 'z', s * 30, -40, 0);
        for (const e of [-1, 1]) f.cyl('black', 24, 12, s * 152, -62, e * 190);
    }
    f.bar('dark', 324, 'x', 0, 350, 28);
    f.bar('dark', 324, 'x', 0, 350, 48);
    f.motor(0, -36, 232, 'x');
    f.box('belt', 8, 1.4, 400, 0, -27, 0);
    f.slab('black', 50, 112, 190, 190, 2, 90, 4, 'z');
    f.slab('metal', 2, 60, 120, 216, 2, 90, 0.5, 'x');
    f.slab('dark', 10, 100, 34, 0, 395, 38, 4, 'x');
    f.cyl('black', 20, 70, 32, 440, 38, 'x');
    f.slab('black', 40, 12, 60, 185, -46, -190, 4);
    f.done();
    body.spool(body.stage, 34, 440, 38, 'x');
    body.screen(body.stage, 184, -14, -190, 70, 44, 0.55);

    const p = new PartBuilder(body, body.bed);
    p.slab('metal', 220, 2, 220, 0, -1.2, 0, 6);
    p.slab('black', 212, 3, 212, 0, -4, 0, 4);
    p.slab('metal', 176, 4, 176, 0, -19, 0, 14);
    for (const x of [-92, 92]) for (const z of [-92, 92]) {
        p.cyl('metal', 9, 11, x, -11, z);
        p.cyl('red', 26, 6, x, -23, z, 'y', 10);
    }
    p.done();
    body.plateTop(216);

    const gantry = body.node(body.stage);
    const g = new PartBuilder(body, gantry);
    g.bar('dark', 316, 'x', 0, 36, 28);
    g.box('belt', 300, 7, 1.2, 0, 41, 17.2);
    for (const s of [-1, 1]) {
        g.slab('black', 46, 64, 5, s * 140, 40, 14.5, 6, 'z');
        for (const y of [18, 62]) g.cyl('black', 16, 8, s * 152, y, 10, 'z');
        g.cyl('brass', 18, 12, s * 126, 24, 28);
    }
    g.motor(-184, 38, 28, 'z');
    g.done();
    body.head = body.node(gantry);
    return {
        headTop: openHead(body, body.head),
        spoolExit: new BABYLON.Vector3(34, 440, -30),
        move(p) { gantry.position.y = p.y; body.head.position.x = p.x; }
    };
}

function buildEnclosed(body) {
    const top = 124, bottom = -286, half = 182;
    const mid = (top + bottom) / 2, tall = top - bottom;
    body.desk(bottom - 16, 400, 400);
    const f = new PartBuilder(body, body.stage);
    for (const x of [-1, 1]) for (const z of [-1, 1]) {
        f.slab('dark', 18, tall, 18, x * half, mid, z * half, 5);
        f.cyl('black', 30, 16, x * 160, bottom - 8, z * 160);
        f.cyl('metal', 9, 330, x * 138, mid - 20, z * 60);
    }
    for (const y of [top - 7, bottom + 14]) {
        const h = y > 0 ? 14 : 28;
        for (const s of [-1, 1]) {
            f.slab('dark', half * 2 - 18, h, 16, 0, y, s * half, 3, 'x');
            f.slab('dark', 16, h, half * 2 - 18, s * half, y, 0, 3, 'z');
        }
    }
    f.box('dark', half * 2 - 10, tall - 10, 3, 0, mid, half + 4);
    f.box('black', half * 2 - 10, 3, half * 2 - 10, 0, bottom + 10, 0);
    f.box('glass', half * 2 - 18, 2, half * 2 - 18, 0, top - 2, 0);
    f.box('glass', half * 2 - 18, tall - 42, 2, 0, mid + 7, -half);
    for (const s of [-1, 1]) f.box('glass', 2, tall - 42, half * 2 - 18, s * half, mid + 7, 0);
    f.slab('metal', 7, 70, 9, half - 22, mid + 20, -half - 8, 3);
    f.box('lamp', 240, 3, 5, 0, top - 16, -half + 12);
    for (const s of [-1, 1]) {
        f.cyl('metal', 10, 330, s * 152, 36, 0, 'z');
        f.box('belt', 1.2, 7, 330, s * 164, 40, 0);
        f.motor(s * 140, 74, half - 26);
    }
    f.slab('black', 56, 14, 26, half + 30, -30, 40, 4, 'x');
    f.done();
    body.spool(body.stage, half + 40, -30, 40, 'x');
    body.screen(body.stage, -120, top + 17, -half + 2, 72, 45, 0.3);

    const p = new PartBuilder(body, body.bed);
    p.slab('metal', 226, 2, 226, 0, -1.2, 0, 8);
    p.slab('black', 220, 5, 220, 0, -5, 0, 6);
    p.slab('dark', 24, 10, 160, -90, -13, 0, 3, 'z');
    p.slab('dark', 24, 10, 160, 90, -13, 0, 3, 'z');
    for (const x of [-1, 1]) for (const z of [-1, 1]) {
        p.slab('dark', 62, 9, 22, x * 118, -13, z * 60, 3, 'x');
        p.cyl('brass', 20, 14, x * 138, -13, z * 60);
    }
    p.done();
    body.plateTop(222);

    const beam = body.node(body.stage);
    const g = new PartBuilder(body, beam);
    g.slab('metal', 300, 16, 16, 0, 38, 28, 3, 'x');
    g.box('belt', 300, 6, 1.2, 0, 40, 19);
    for (const s of [-1, 1]) g.slab('black', 32, 26, 44, s * 150, 38, 22, 5);
    g.done();
    body.head = body.node(beam);
    return {
        headTop: closedHead(body, body.head, 'dark'),
        spoolExit: new BABYLON.Vector3(120, 60, half - 6),
        move(p) { beam.position.z = p.z; body.head.position.x = p.x; }
    };
}

function buildDelta(body) {
    const towers = [90, 210, 330].map(a => a * Math.PI / 180);
    const R = 186, joint = 160, ring = 26, armLength = 315, armBase = 27, top = 620;
    body.desk(-88, 380, 360);
    const f = new PartBuilder(body, body.stage);
    for (const a of towers) {
        // Local x runs around the machine, local -z points in at the plate.
        const t = f.at(Math.cos(a) * R, 0, Math.sin(a) * R, 0, Math.PI / 2 - a);
        t.bar('metal', top + 70, 'y', 0, (top - 70) / 2, 0);
        t.box('belt', 6, top, 1.2, -6, top / 2 - 10, -11.5);
        t.box('belt', 6, top, 1.2, 6, top / 2 - 10, -11.5);
        t.slab('teal', 54, 44, 42, 0, -52, 0, 6);
        t.slab('teal', 54, 30, 42, 0, top, 0, 6);
        t.motor(0, -50, 34, 'z');
        t.cyl('black', 28, 12, 0, -80, 0);
        // The straight bars joining the towers sit halfway to the next one.
        const m = f.at(0, 0, 0, 0, -a - Math.PI / 3 + Math.PI / 2);
        for (const y of [-62, -40, top]) m.bar('metal', R * 1.732 - 52, 'x', 0, y, R / 2);
    }
    f.cyl('dark', 236, 5, 0, -26, 0, 'y', 48);
    f.slab('teal', 40, 14, 70, 0, -62, -132, 4);
    f.cyl('dark', 180, 5, 0, top + 13, 0, 'y', 40);
    f.done();
    body.spool(body.stage, 0, top + 42, 0, 'y');
    body.screen(body.stage, 0, -48, -172, 84, 52, 0.6);

    const p = new PartBuilder(body, body.bed);
    p.cyl('metal', 298, 3, 0, -1.7, 0, 'y', 64);
    p.cyl('black', 290, 4, 0, -5, 0, 'y', 64);
    for (const a of towers) p.cyl('metal', 10, 18, Math.cos(a + 1) * 100, -15, Math.sin(a + 1) * 100);
    p.done();
    body.plateTop(294, true);

    body.head = body.node(body.stage);
    const h = new PartBuilder(body, body.head);
    hotEnd(h);
    h.cyl('teal', 58, 7, 0, armBase, 0, 'y', 6);
    h.cyl('metal', 10, 30, 0, 44, 0);
    for (let i = 0; i < 9; i++) h.cyl('metal', 23, 1.4, 0, 33 + i * 3, 0, 'y', 24);
    body.fan(h, 0, 46, -17, 28);
    for (const a of towers) {
        h.at(Math.cos(a) * ring, armBase, Math.sin(a) * ring, 0, Math.PI / 2 - a).cyl('black', 8, 52, 0, 0, 0, 'x');
    }
    h.done();

    const carriages = towers.map(a => {
        const node = body.node(body.stage, Math.cos(a) * joint, 0, Math.sin(a) * joint);
        const c = new PartBuilder(body, node).at(0, 0, 0, 0, Math.PI / 2 - a);
        c.slab('teal', 44, 46, 10, 0, 8, 10, 5, 'z');
        c.cyl('black', 8, 52, 0, 0, 0, 'x');
        c.done();
        return node;
    });
    for (const a of towers) for (const side of [-1, 1]) {
        const node = body.node(body.stage);
        const r = new PartBuilder(body, node);
        r.cyl('black', 6, armLength - 14, 0, 0, 0, 'z', 10);
        for (const e of [-1, 1]) r.cyl('metal', 9, 10, 0, 0, e * (armLength / 2 - 4), 'z', 12);
        r.done();
        body.arms.push({ node, a, sx: -Math.sin(a) * side * 22, sz: Math.cos(a) * side * 22 });
    }

    const low = new BABYLON.Vector3(), high = new BABYLON.Vector3();
    return {
        headTop: 60,
        spoolExit: new BABYLON.Vector3(0, top + 14, 0),
        move(p) {
            body.head.position.copyFrom(p);
            // Each arm is a fixed length, so where the head goes decides how high its carriage is.
            const heights = towers.map((a, i) => {
                const dx = Math.cos(a) * (joint - ring) - p.x, dz = Math.sin(a) * (joint - ring) - p.z;
                const y = p.y + armBase + Math.sqrt(Math.max(0, armLength * armLength - dx * dx - dz * dz));
                carriages[i].position.y = y;
                return y;
            });
            body.arms.forEach((arm, i) => {
                const c = Math.cos(arm.a), s = Math.sin(arm.a);
                low.set(p.x + c * ring + arm.sx, p.y + armBase, p.z + s * ring + arm.sz);
                high.set(c * joint + arm.sx, heights[i >> 1], s * joint + arm.sz);
                BABYLON.Vector3.LerpToRef(low, high, 0.5, arm.node.position);
                arm.node.lookAt(high);
            });
        }
    };
}

function buildOneArm(body) {
    body.desk(-66, 380, 330);
    const f = new PartBuilder(body, body.stage);
    f.slab('white', 330, 34, 300, 22, -45, 0, 26);
    f.slab('black', 300, 4, 270, 22, -64, 0, 20);
    f.box('black', 190, 1, 250, 0, -27.6, 0);
    for (const s of [-1, 1]) f.cyl('metal', 8, 290, s * 60, -24, 0, 'z');
    f.slab('white', 48, 330, 62, 158, 136, 32, 12);
    f.box('black', 1, 270, 16, 133.6, 140, 32);
    f.slab('teal', 49, 8, 63, 158, 296, 32, 12);
    f.slab('white', 10, 70, 26, 158, 330, 32, 4, 'x');
    f.cyl('black', 18, 62, 140, 372, 32, 'x');
    f.done();
    body.spool(body.stage, 124, 372, 32, 'x', 70);
    body.screen(body.stage, 134, -8, -128, 74, 46, 0.8);

    const p = new PartBuilder(body, body.bed);
    p.slab('metal', 216, 2, 216, 0, -1.2, 0, 10);
    p.slab('black', 208, 5, 208, 0, -5, 0, 8);
    p.slab('white', 150, 9, 150, 0, -13, 0, 12);
    p.done();
    body.plateTop(210);

    const arm = body.node(body.stage);
    const g = new PartBuilder(body, arm);
    g.slab('white', 290, 30, 24, -6, 40, 32, 7, 'x');
    g.box('black', 250, 9, 1, -16, 40, 19.8);
    g.slab('teal', 30, 58, 74, 146, 40, 32, 8, 'x');
    g.slab('teal', 6, 31, 25, -150, 40, 32, 7, 'x');
    g.done();
    body.head = body.node(arm);
    return {
        headTop: closedHead(body, body.head, 'white'),
        spoolExit: new BABYLON.Vector3(100, 372, -30),
        move(p) { arm.position.y = p.y; body.head.position.x = p.x; }
    };
}
