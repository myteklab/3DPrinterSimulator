/**
 * 3D Printer Simulator with Babylon.js
 * Renders printer, build plate, and progressively builds geometry
 */
class PrinterSimulator {
    constructor(canvas) {
        this.canvas = canvas;
        this.engine = new BABYLON.Engine(canvas, true, { preserveDrawingBuffer: true });
        // Render at CSS pixel resolution (not retina) to reduce GPU load in iframe
        this.engine.setHardwareScalingLevel(1);
        this.scene = null;
        this.camera = null;
        this.printHead = null;
        this.printedGeometry = [];
        this.pathLines = [];
        this.commands = [];
        this.currentCommandIndex = 0;
        this.lapse = null;     // the time-lapse on show
        this.failures = null;  // what goes wrong in this print, or null for a perfect printer
        this.falling = null;
        this.isPlaying = false;
        this.speed = 1.0;
        this.nozzleDiameter = 0.4;
        this.layerMergeInterval = 3; // Merge geometry every N layers (reduced from 5)
        this.mergedMeshes = [];
        this.simplificationLevel = 1.0; // 1.0 = normal, 2.0 = skip every other segment, etc.
        this.maxGeometryCount = 5000; // Max geometry pieces before forcing merge
        this.useLineRendering = true; // Use lines instead of cylinders for massive performance boost
        this.allPoints = []; // All points for the entire print (single array)
        this.pathSegments = []; // Array of separate path segments (for travel move breaks)
        this.allPathSegments = []; // Permanent storage of ALL segments for final quality render (never cleared during freezing)
        this.currentSegment = []; // Current segment being built
        this.lineMesh = null; // Single updateable line mesh
        this.updateCounter = 0; // Counter to batch updates
        this.totalPointCount = 0; // Running counter of points across all active segments (avoids .reduce())
        this.lineThickness = 0.4; // Nozzle diameter in mm (default 0.4mm - standard size)
        this.filamentColor = new BABYLON.Color3(1, 0.42, 0.21); // Default orange
        this.lockedPrintColor = null; // Color locked at start of print to prevent mid-print changes
        this.rainbowMode = false; // Rainbow layers for learning
        this.printMaterial = null; // Reusable material for print mesh
        this.activeMaterial = null; // Cached material for active tube mesh
        this.frozenMaterial = null; // Shared material for all frozen geometry (non-rainbow)
        this.rainbowMaterial = null; // White; the colors are in the tubes themselves
        this.overhangLayers = []; // {z, mesh}: walls printed over air, see setOverhangs
        this.overhangsVisible = true;
        this._printedZ = null;    // highest layer printed so far; null shows every overhang
        this.frameAccumulator = 0; // For handling fractional speeds
        this.lastFrameTime = 0;
        this.body = null;         // the printer drawn around the plate, see PrinterModels.js
        this.headVisible = true;
        this.bodyVisible = true;
        this.bedVisible = true;
        this.parked = true;       // head up and out of the way, no print under way
        this.presenting = false;  // parked after a finished print, with the plate slid forward
        this.printBox = null;     // {center, size, top} of the loaded print, in scene axes
        this.layerTops = [];      // height of each layer of the loaded print, bottom first
        this.cut = null;          // layers left showing by Look inside; null shows all
        this.viewMode = 'printer';
        this._viewMove = null;

        // Smooth interpolation for realistic slow-speed printing
        this.commandProgress = 0; // 0 to 1, progress through current command
        this.useInterpolation = false; // Enable at slow speeds only
        this.lastInterpolatedPosition = null; // Last position where we added geometry

        // Performance optimization - cache tube meshes to avoid constant recreation
        this.tubeMeshCache = []; // Cache of reusable tube meshes
        this.lastSegmentCount = 0; // Track if segments changed

        // Temperature simulation
        this.currentHotendTemp = 20; // Room temperature
        this.currentBedTemp = 20;
        this.targetHotendTemp = 200; // PLA default
        this.targetBedTemp = 60;
        this.isHeating = false;
        this.heatupInterval = null;
        this.lastTempFluctuation = 0; // Timestamp for throttling fluctuation updates

        // Quick print mode
        this.quickPrintMode = false;

        // Performance optimization - freeze old geometry
        this.maxActiveSegments = 20; // REDUCED: Maximum segments to rebuild each frame (was 30)
        this.frozenMeshes = []; // Array of frozen geometry meshes

        this.initScene();
        this.startRenderLoop();
        // The canvas also changes size without the window doing so, when a panel beside it does.
        if (window.ResizeObserver) new ResizeObserver(() => this.refit()).observe(canvas);
        else window.addEventListener('resize', () => this.refit());
    }

    /**
     * Initialize Babylon.js scene
     */
    initScene() {
        this.scene = new BABYLON.Scene(this.engine);
        this.scene.clearColor = new BABYLON.Color3(0.075, 0.08, 0.09);

        // Camera
        this.camera = new BABYLON.ArcRotateCamera(
            "camera",
            -Math.PI / 2,
            Math.PI / 3,
            150,
            new BABYLON.Vector3(0, 0, 0),
            this.scene
        );
        this.camera.attachControl(this.canvas, true);
        this.camera.wheelPrecision = 2;
        // A trackpad sends many small wheel events; a fixed step per event made zoom jump.
        // A share of the distance per event is smooth on both a trackpad and a mouse wheel.
        this.camera.wheelDeltaPercentage = 0.01;
        this.camera.lowerRadiusLimit = 20;
        this.camera.upperRadiusLimit = 2600;
        this.camera.upperBetaLimit = 1.54; // level with the plate, not under it
        this.camera.minZ = 2;

        // Enable right-click panning
        this.camera.panningSensibility = 50; // Lower = faster panning
        this.camera.panningAxis = new BABYLON.Vector3(1, 1, 0); // Pan in X and Y
        this.camera.panningInertia = 0.7; // Smooth panning

        // Lighting - optimized to show layer lines without harsh diagonal shadows
        // Use only hemispheric light pointing straight down for even top-lighting
        this.mainLight = new BABYLON.HemisphericLight(
            "light1",
            new BABYLON.Vector3(0, 1, 0), // Straight down
            this.scene
        );
        this.mainLight.intensity = 0.6; // Lower intensity for better layer visibility
        // Lower ground color creates more contrast to show layer detail
        this.mainLight.groundColor = new BABYLON.Color3(0.3, 0.3, 0.3);
        this.mainLight.diffuse = new BABYLON.Color3(1, 1, 1);
        this.mainLight.specular = new BABYLON.Color3(0, 0, 0); // No specular

        // Store default lighting settings - "Layers" preset for best layer visibility
        this.lightingSettings = {
            brightness: 0.6,
            shadowSoftness: 0.3,
            detailLevel: 0.5  // Higher = more layer detail visible (emissive = 1 - detailLevel)
        };

        // Metal needs a light with a direction to look like metal. It reaches only the printer:
        // the Look presets are tuned for how layers shade under the main light alone.
        this.printerLight = new BABYLON.DirectionalLight("printerLight", new BABYLON.Vector3(0.35, -0.75, 0.55), this.scene);
        this.printerLight.intensity = 0.7;

        // The print is drawn in groups 1 and 2 and used to cover the machine wherever they
        // overlapped. Keeping the depth lets a post in front of the print hide it.
        this.scene.setRenderingAutoClearDepthStencil(1, false);
        this.scene.setRenderingAutoClearDepthStencil(2, false);

        this.setPrinterStyle(DEFAULT_PRINTER);
        this.scene.onBeforeRenderObservable.add(() => this.updatePrinter());
        // A drag or a scroll takes the camera back from a view change still under way.
        const letGo = () => { this._viewMove = null; };
        this.canvas.addEventListener('pointerdown', letGo);
        this.canvas.addEventListener('wheel', letGo, { passive: true });

        // Stands in for the plate when it is hidden
        const grid = BABYLON.MeshBuilder.CreateGround("grid", {
            width: 220,
            height: 220,
            subdivisions: 22
        }, this.scene);
        grid.position.y = -0.1;
        grid.isPickable = false;
        grid.setEnabled(false);
        this.grid = grid;
        const gridMaterial = new BABYLON.GridMaterial("gridMaterial", this.scene);
        gridMaterial.majorUnitFrequency = 10;
        gridMaterial.minorUnitVisibility = 0.3;
        gridMaterial.gridRatio = 10;
        gridMaterial.backFaceCulling = false;
        gridMaterial.mainColor = new BABYLON.Color3(0.2, 0.21, 0.23);
        gridMaterial.lineColor = new BABYLON.Color3(0.38, 0.4, 0.44);
        gridMaterial.opacity = 0.8;
        grid.material = gridMaterial;
    }

    /**
     * Swap the machine around the plate. The print, the models and a running job stay as they are.
     */
    setPrinterStyle(id) {
        this.stopLapse();
        const old = this.body;
        const body = new PrinterBody(this.scene, id, this.filamentColor);
        if (old) {
            body.pos.copyFrom(old.pos);
            body.target.copyFrom(old.target);
            body.rate = old.rate;
        }
        this.camera.parent = body.room;
        if (old) old.dispose();
        this.body = body;
        this.printHead = body.head;
        this.printHeadMaterial = body.materials.hot;
        this.isRetracted = false;
        this.printerLight.includedOnlyMeshes = body.meshes.slice();
        this.applyVisibility();
        if (this.parked) {
            this.parkHead(this.presenting);
            body.pos.copyFrom(body.target);
        }
        body.place();
        if (old) this.setView('printer');
        else this.jumpToView(this.viewFor('printer'));
    }

    applyVisibility() {
        this.body.stage.setEnabled(this.bodyVisible);
        this.body.head.setEnabled(this.headVisible);
        this.body.bed.setEnabled(this.bedVisible);
        if (this.grid) this.grid.setEnabled(!this.bedVisible);
    }

    /** Send the nozzle to a point in scene axes. */
    moveHead(x, y, z, rate) {
        this.body.aim(x, y, z, rate);
        this.presenting = false;
        if (this.parked) {
            this.parked = false;
            this.followPrint();
        }
    }

    startOfPrint() {
        const first = this.commands.find(cmd => cmd.extruding) || this.commands[0];
        return first ? first.from : null;
    }

    /** Top of whatever stands on the plate: a finished print, or the models waiting for one. */
    topOfPlate() {
        let top = this.printBox && (this.frozenMeshes.length || this.mergedMeshes.length || this.printedGeometry.length) ? this.printBox.top : 0;
        for (const mesh of this.scene.meshes) {
            if (mesh.metadata && mesh.metadata.modelId && mesh.isEnabled()) {
                top = Math.max(top, mesh.getBoundingInfo().boundingBox.maximumWorld.y);
            }
        }
        return top;
    }

    /** Head up and aside. After a print a sliding plate also comes forward, as real ones do. */
    parkHead(present = false) {
        const { park, present: forward } = this.body.style;
        this.parked = true;
        this.presenting = present;
        const y = Math.max(100, Math.min(235, this.topOfPlate() + 35));
        this.body.aim(park.x, y, present && forward ? forward : park.z, PARK_RATE);
    }

    updatePrinter() {
        const dt = this.engine.getDeltaTime() / 1000;
        // Models are added, dragged and resized in many places; looking twice a second is
        // simpler than having each of them tell the head to make room.
        this._parkCheck = (this._parkCheck || 0) + dt;
        if (this.parked && !this.lapse && this._parkCheck > 0.5) {
            this._parkCheck = 0;
            this.parkHead(this.presenting);
        }
        this.moveLapse(dt);
        this.body.smooth = this.isPlaying ? Math.min(1, Math.max(0, (this.speed - 2) / 6)) * 0.3 : 0;
        this.body.step(dt, this.isPlaying);
        this.hangStrand(dt);
        this.glowHead(dt);
        this.updateView(dt);
        this.moveFalling(dt);
        if (this.onFrame) this.onFrame();

        this._screenCheck = (this._screenCheck || 0) + dt;
        if (this._screenCheck > 0.25) {
            this._screenCheck = 0;
            const total = this.commands.length;
            const done = total ? this.currentCommandIndex / total * 100 : 0;
            this.body.showStatus({
                state: this.isHeating ? 'Heating' : this.isPlaying ? 'Printing' : done >= 100 ? 'Finished' : done > 0 ? 'Paused' : 'Ready',
                hot: this.currentHotendTemp,
                bed: this.currentBedTemp,
                percent: done
            });
            if (this.onPrintState) this.onPrintState(this.isPlaying || this.isHeating || this.isQuickPrinting ? 0 : this.layersPrinted());
        }
    }

    /** Plastic with nothing under it hangs from the nozzle down to the loops it has already made. */
    hangStrand(dt) {
        if (!this.strandTo || this.falling || this.parked || this.cut !== null || this.currentCommandIndex >= this.commands.length) {
            this.dropStrand();
            return;
        }
        const top = this.body.pos, low = this.strandLow || (this.strandLow = this.strandTo.clone());
        // Hundreds of loops a second would whip the end about
        BABYLON.Vector3.LerpToRef(low, this.strandTo, this.speed > 10 ? 1 - Math.exp(-dt / 0.25) : 1, low);
        const fall = Math.max(0, top.y - low.y);
        const path = BABYLON.Curve3.CreateCubicBezier(top, top.add(new BABYLON.Vector3(0, -fall * 0.6, 0)), low.add(new BABYLON.Vector3(0, fall * 0.3, 0)), low, 16).getPoints();
        if (this.strand) {
            BABYLON.MeshBuilder.CreateTube('strand', { path, instance: this.strand });
            return;
        }
        this.strand = BABYLON.MeshBuilder.CreateTube('strand', { path, radius: this.lineThickness / 2, tessellation: 5, updatable: true }, this.scene);
        this.strand.material = this.makePlastic('strandMat', this.rainbowMode ? this.getLayerColor(this.commands[this.currentCommandIndex].layer || 0) : this.lockedPrintColor || this.filamentColor);
        this.strand.renderingGroupId = 1;
        this.strand.isPickable = false;
        this.strand.alwaysSelectAsActiveMesh = true;
    }

    dropStrand() {
        if (this.strand) this.strand.dispose(false, true);
        this.strand = this.strandLow = null;
    }

    /**
     * The hot end turns blue while it travels without printing. It fades there and back: at speed
     * 100 a straight swap flashed red and blue 30 times a second, which can set off a seizure.
     */
    glowHead(dt) {
        const blue = this.isRetracted && this.isPlaying && this.speed <= 10;
        const to = blue ? new BABYLON.Color3(0.2, 0.5, 1) : new BABYLON.Color3(0.2, 0.1, 0.1);
        const mat = this.printHeadMaterial;
        mat.emissiveColor = BABYLON.Color3.Lerp(mat.emissiveColor, to, 1 - Math.exp(-dt / 0.6));
    }

    /**
     * Camera for a view: 'printer' is the whole machine, 'close' is the print, or the models
     * and plate before there is one. Targets are measured from the room, which the camera rides on.
     */
    viewFor(mode) {
        const v = this.body.style.view;
        if (mode === 'printer') {
            const view = { alpha: v.alpha, beta: v.beta, target: new BABYLON.Vector3(...v.target) };
            const bar = document.getElementById('view-bar');
            const height = this.engine.getRenderHeight() || 1;
            const covered = bar && getComputedStyle(bar).position === 'absolute' ? Math.min(0.3, 60 / (this.canvas.clientHeight || height)) : 0;
            view.radius = Math.max(v.radius, this.body.fitRadius(view, this.camera.fov, this.engine.getRenderWidth() / height, covered));
            this._fitted = view.radius;
            return view;
        }
        const box = this.printBox;
        if (!box) {
            return { alpha: v.alpha, beta: 1.1, radius: 330, target: new BABYLON.Vector3(0, 15, 0).subtract(this.body.roomAt(this.body.target)) };
        }
        let target = box.center.clone();
        if (this.parked) {
            target.subtractInPlace(this.body.roomAt(this.body.target));
        } else if (this.body.id === 'cube') {
            target.y = -target.y; // the nozzle stays put here and the print sinks below it
        } else if (this.body.id !== 'delta') {
            target.z = 0; // the plate slides either side of the nozzle
        }
        return { alpha: v.alpha, beta: 1.2, radius: Math.max(150, Math.min(520, box.size * 3)), target };
    }

    /** New canvas size. The whole printer stays in frame unless the student has zoomed. */
    refit() {
        this.engine.resize();
        if (this.viewMode === 'printer' && !this._viewMove && Math.abs(this.camera.radius - this._fitted) <= 1) {
            this.camera.radius = this.viewFor('printer').radius;
        }
        this.scene.render(); // resizing wipes the canvas, which showed black until the next frame
    }

    /** Paused: the head moves off the print, as a real one does, so that it can be seen. */
    stepAside() {
        this.pause();
        if (this.currentCommandIndex === 0) return;
        this.parkHead();
        this.followPrint();
    }

    jumpToView(to) {
        // The target goes first: setting it makes Babylon work the angles and distance out again.
        this.camera.target = to.target;
        this.camera.alpha = to.alpha;
        this.camera.beta = to.beta;
        this.camera.radius = to.radius;
    }

    setView(mode) {
        this.viewMode = mode;
        this.startViewMove(this.viewFor(mode));
        if (this.onViewChange) this.onViewChange(mode);
    }

    /** Keep the print in frame when the plate moves off, without undoing the student's own angle or zoom. */
    followPrint() {
        if (this.viewMode !== 'close') return;
        const { alpha, beta, radius } = this._viewMove ? this._viewMove.to : this.camera;
        this.startViewMove({ alpha, beta, radius, target: this.viewFor('close').target });
    }

    startViewMove(to) {
        const c = this.camera;
        // Turn the short way round if the student has circled the printer.
        const lap = Math.PI * 2;
        to.alpha += Math.round((c.alpha - to.alpha) / lap) * lap;
        this._viewMove = { t: 0, to, from: { alpha: c.alpha, beta: c.beta, radius: c.radius, target: c.target.clone() } };
    }

    updateView(dt) {
        const m = this._viewMove;
        if (!m) return;
        m.t = Math.min(1, m.t + dt / 0.9);
        const k = m.t * m.t * (3 - 2 * m.t);
        const mix = (a, b) => a + (b - a) * k;
        this.jumpToView({
            alpha: mix(m.from.alpha, m.to.alpha),
            beta: mix(m.from.beta, m.to.beta),
            radius: mix(m.from.radius, m.to.radius),
            target: BABYLON.Vector3.Lerp(m.from.target, m.to.target, k)
        });
        if (m.t === 1) this._viewMove = null;
    }

    /**
     * Load G-code commands
     */
    loadCommands(commands) {
        this.commands = commands.filter(cmd => cmd.type === 'move');
        this.commands.forEach((cmd, i) => { cmd.index = i; });
        this.failures = null;
        this.currentCommandIndex = 0;
        this.clearPrint();

        // Lock the color at load time to prevent mid-print color changes
        this.lockedPrintColor = this.filamentColor.clone();

        if (this.commands.length > 0) {
            // Only what is printed counts: the G-code also homes, and lifts 10 mm at the end.
            const min = { x: Infinity, y: Infinity }, max = { x: -Infinity, y: -Infinity };
            const tops = new Set();
            for (const { extruding, to } of this.commands) {
                if (!extruding) continue;
                min.x = Math.min(min.x, to.x); max.x = Math.max(max.x, to.x);
                min.y = Math.min(min.y, to.y); max.y = Math.max(max.y, to.y);
                tops.add(to.z);
            }
            this.layerTops = [...tops].sort((a, b) => a - b);
            const top = this.layerTops[this.layerTops.length - 1] || 0;
            this.printBox = {
                center: new BABYLON.Vector3((min.x + max.x) / 2, top / 2, (min.y + max.y) / 2),
                size: Math.max(max.x - min.x, max.y - min.y, top),
                top
            };
            this.parkHead();
            // A second Slice keeps the zoom the student has set.
            if (this.viewMode === 'close') this.followPrint();
            else this.setView('close');
        }
    }

    // Walls printed over air, drawn as a highlight just outside the wall.
    // Right after Slice every one shows; once printing starts each appears
    // when the nozzle reaches its layer. runs: [{z, runs: [[[x, y], ...]]}] in
    // G-code millimetres.
    setOverhangs(layers, hex) {
        this._disposeOverhangs();
        if (!layers || !layers.length) return;
        const color = BABYLON.Color3.FromHexString(hex);
        const mat = new BABYLON.StandardMaterial('overhangMat', this.scene);
        mat.diffuseColor = color;
        mat.emissiveColor = color.scale(0.85);
        mat.specularColor = new BABYLON.Color3(0, 0, 0);
        this.overhangMaterial = mat;
        const radius = this.lineThickness * 0.8; // a little proud of the wall, or it hides inside it
        for (const layer of layers) {
            const tubes = [];
            for (const run of layer.runs) {
                try {
                    tubes.push(BABYLON.MeshBuilder.CreateTube('overhang', {
                        path: run.map(([x, y]) => new BABYLON.Vector3(x, layer.z, y)),
                        radius, tessellation: 6, cap: BABYLON.Mesh.CAP_ALL
                    }, this.scene));
                } catch (e) { /* a run of repeated points */ }
            }
            if (!tubes.length) continue;
            const mesh = tubes.length === 1 ? tubes[0] : BABYLON.Mesh.MergeMeshes(tubes, true, true);
            if (!mesh) continue;
            mesh.material = mat;
            mesh.renderingGroupId = 1;
            mesh.isPickable = false;
            this.overhangLayers.push({ z: layer.z, mesh });
        }
        this._updateOverhangVisibility();
    }

    setOverhangsVisible(on) {
        this.overhangsVisible = on;
        this._updateOverhangVisibility();
    }

    _updateOverhangVisibility() {
        // A bridge that sags, or a part that falls, leaves its highlight behind in the air
        const moved = this._printedZ !== null && this.failures && this.failures.events.length + this.failures.warps.length > 0;
        for (const o of this.overhangLayers) {
            const cut = this.cut === null ? Infinity : this.layerTops[this.cut - 1] + 1e-3;
            o.mesh.setEnabled(this.overhangsVisible && !moved && o.z <= cut && (this._printedZ === null || o.z <= this._printedZ + 1e-6));
        }
    }

    _disposeOverhangs() {
        for (const o of this.overhangLayers) o.mesh.dispose();
        this.overhangLayers = [];
        if (this.overhangMaterial) { this.overhangMaterial.dispose(); this.overhangMaterial = null; }
    }

    /**
     * Clear all printed geometry
     */
    clearPrint() {
        this.stopLapse();
        // Clean up print interaction if active
        this.disablePrintInteraction();
        this.settleFalling();
        this.strandTo = null;
        this.dropStrand();
        this.cutAt(null);
        this.met = new Set();
        this.bentTo = null;
        this.drawing = null;
        this._printedZ = null;
        this._updateOverhangVisibility();

        // Dispose active tube mesh
        if (this.lineMesh) {
            this.lineMesh.dispose();
            this.lineMesh = null;
        }

        // Dispose cached active material
        if (this.activeMaterial) {
            this.activeMaterial.dispose();
            this.activeMaterial = null;
        }

        // Dispose frozen meshes (meshes only — shared material disposed separately)
        if (this.frozenMeshes) {
            this.frozenMeshes.forEach(mesh => {
                // Dispose rainbow-specific materials (not the shared frozenMaterial)
                if (mesh.material && mesh.material !== this.frozenMaterial) {
                    mesh.material.dispose();
                }
                mesh.dispose();
            });
            this.frozenMeshes = [];
        }

        // Dispose shared frozen material
        if (this.frozenMaterial) {
            this.frozenMaterial.dispose();
            this.frozenMaterial = null;
        }

        this.dropSharedMaterials();

        // Dispose print material
        if (this.printMaterial) {
            this.printMaterial.dispose();
            this.printMaterial = null;
        }

        this.printedGeometry.forEach(mesh => {
            if (mesh.material) {
                mesh.material.dispose();
            }
            mesh.dispose();
        });
        this.printedGeometry = [];

        this.pathLines.forEach(line => line.dispose());
        this.pathLines = [];

        this.mergedMeshes.forEach(mesh => {
            if (mesh.material) {
                mesh.material.dispose();
            }
            mesh.dispose();
        });
        this.mergedMeshes = [];

        this.allPoints = [];
        this.pathSegments = [];
        this.allPathSegments = []; // Clear permanent segment storage too
        this.currentSegment = [];
        this.updateCounter = 0;
        this.totalPointCount = 0; // Reset running counter
        this.lockedPrintColor = null; // Unlock color when clearing

        // Don't reset print head position here - it will be set correctly in loadCommands() or play()
    }

    /**
     * Start printing animation
     */
    play() {
        // Pressing Print on a finished print starts it over
        if (this.commands.length && this.currentCommandIndex >= this.commands.length) this.reset();
        this.planPrint();
        this.isPlaying = true;
        this.lastFrameTime = 0; // Reset timing
        this.frameAccumulator = 0;

        if (this.currentCommandIndex === 0) this.goToStart();

        this.animate();
    }

    goToStart(rate) {
        const from = this.startOfPrint();
        if (!from) return;
        this.moveHead(from.x, from.z, from.y, rate);
    }

    /**
     * Pause printing animation
     */
    pause() {
        this.isPlaying = false;
        this.lastFrameTime = 0; // Reset timing for next play
    }

    /**
     * Reset printer to start
     */
    reset() {
        this.pause();
        this.currentCommandIndex = 0;
        this.frameAccumulator = 0;
        this.lastFrameTime = 0;
        this.clearPrint();
        this.resetTemperature();
        this.parkHead();
        this.followPrint();
    }

    /**
     * Animation loop for printing
     */
    animate() {
        if (!this.isPlaying || this.currentCommandIndex >= this.commands.length) {
            if (this.currentCommandIndex >= this.commands.length) {
                this.isPlaying = false;
                // Freeze final segment before finishing
                if (this.currentSegment.length > 1) {
                    const segmentCopy = this.takeSegment();
                    this.allPathSegments.push(segmentCopy);
                    this.freezeSegment(segmentCopy);
                    this.currentSegment = [];
                }
                // Dispose active tube mesh since everything is now frozen
                if (this.lineMesh) {
                    this.lineMesh.dispose();
                    this.lineMesh = null;
                }
                // Frozen geometry is already 3D tubes — no need for expensive
                // finalQualityRender() which would block UI for seconds rebuilding everything.
                // Just merge remaining frozen meshes for cleaner draw calls.
                this.mergeFrozenMeshes();
                // Enable click-to-remove interaction on the finished print
                this.enablePrintInteraction();
                this.parkHead(true);
                this.followPrint();
                this.onComplete && this.onComplete();
            }
            return;
        }

        // Calculate delta time
        const currentTime = performance.now();
        if (this.lastFrameTime === 0) {
            this.lastFrameTime = currentTime;
        }
        const deltaTime = (currentTime - this.lastFrameTime) / 1000; // Convert to seconds
        this.lastFrameTime = currentTime;

        // Nothing lands until the part has: loops drawn during the fall hung in the air around it
        if (this.falling) {
            requestAnimationFrame(() => this.animate());
            return;
        }

        // Enable smooth interpolation at slow-medium speeds for realistic appearance
        const newInterpolationMode = this.speed <= 30;

        // If we're switching modes, reset interpolation state
        if (this.useInterpolation !== newInterpolationMode) {
            this.commandProgress = 0;
            this.lastInterpolatedPosition = null;
            this.frameAccumulator = 0; // Reset batch accumulator too

            // If switching TO interpolation mode, ensure we're at a command boundary
            if (newInterpolationMode && this.currentCommandIndex < this.commands.length) {
                // Get current command's starting position for clean interpolation start
                const cmd = this.commands[this.currentCommandIndex];
                if (cmd && cmd.type === 'move') {
                    this.lastInterpolatedPosition = new BABYLON.Vector3(
                        cmd.from.x,
                        cmd.from.z,
                        cmd.from.y
                    );
                }
            }
        }
        this.useInterpolation = newInterpolationMode;

        if (this.useInterpolation && this.currentCommandIndex < this.commands.length) {
            // INTERPOLATION MODE: Smooth movement through commands
            const command = this.commands[this.currentCommandIndex];

            // Progress through current command based on speed
            const progressPerSecond = 10 * this.speed; // Commands per second
            const progressIncrement = progressPerSecond * deltaTime;

            this.commandProgress += progressIncrement;

            if (this.commandProgress >= 1.0) {
                // Command complete - execute it normally and move to next
                this.executeCommand(command);

                if (command.type === 'move') {
                    const to = new BABYLON.Vector3(
                        command.to.x,
                        command.to.z,
                        command.to.y
                    );

                    // Complete the final segment if we were extruding
                    if (command.extruding && !command.drawn && this.lastInterpolatedPosition) {
                        const distance = BABYLON.Vector3.Distance(this.lastInterpolatedPosition, to);
                        if (distance > 0.001) {
                            // Add final segment to exact end point
                            if (this.currentSegment.length === 0) {
                                this.currentSegment.push(this.lastInterpolatedPosition.clone());
                            }
                            this.currentSegment.push(to.clone());
                            this.updateLineMesh();
                        }
                    }

                    // Ensure print head is at final position
                    this.moveHead(to.x, to.y, to.z);

                    // Freeze completed segment on travel moves
                    if (!command.extruding && this.currentSegment.length > 1) {
                        const segmentCopy = this.takeSegment();
                        this.allPathSegments.push(segmentCopy);
                        this.freezeSegment(segmentCopy);
                        this.currentSegment = [];
                        this.lastSegmentCount = 0;
                    }
                }

                this.currentCommandIndex++;
                this.commandProgress = 0;
                this.lastInterpolatedPosition = null; // Reset for next command

                // Merge layers periodically for performance
                const currentLayer = command?.layer || 0;
                if (currentLayer > 0 && currentLayer % this.layerMergeInterval === 0) {
                    this.mergeLayers(currentLayer - this.layerMergeInterval, currentLayer);
                }
            } else if (command.type === 'move') {
                // Partially execute - move print head and show partial extrusion
                this.executeCommandPartial(command, this.commandProgress);
            }
        } else {
            // FAST MODE: Batch command execution
            // Accumulate progress based on speed and delta time
            const commandsPerSecond = 10 * this.speed;
            this.frameAccumulator += commandsPerSecond * deltaTime;

            // Cap the accumulator to prevent huge backlogs
            const maxAccumulator = 1000;
            if (this.frameAccumulator > maxAccumulator) {
                this.frameAccumulator = maxAccumulator;
            }

            // Process accumulated commands
            let commandsToProcess = Math.floor(this.frameAccumulator);
            this.frameAccumulator -= commandsToProcess;

            for (let i = 0; i < commandsToProcess && !this.falling && this.currentCommandIndex < this.commands.length; i++) {
                this.executeCommand(this.commands[this.currentCommandIndex]);
                this.currentCommandIndex++;

                // Merge layers periodically for performance
                const currentLayer = this.commands[this.currentCommandIndex - 1]?.layer || 0;
                if (currentLayer > 0 && currentLayer % this.layerMergeInterval === 0) {
                    this.mergeLayers(currentLayer - this.layerMergeInterval, currentLayer);
                }
            }
        }

        // Simulate temperature fluctuation during printing (realistic PID controller behavior)
        if (this.isPlaying && !this.isHeating) {
            this.fluctuateTemperatures();
        }

        // Update progress callback (every frame for smooth UI updates)
        if (this.onProgress && this.currentCommandIndex > 0) {
            const cmd = this.commands[this.currentCommandIndex - 1] || {};
            this.onProgress({
                commandIndex: this.currentCommandIndex,
                totalCommands: this.commands.length,
                layer: cmd.layer || 0,
                position: cmd.to || { x: 0, y: 0, z: 0 },
                extruding: cmd.extruding || false,
                retracting: this.isRetracted || false
            });
        }

        // Continue animation
        requestAnimationFrame(() => this.animate());
    }

    /**
     * Execute a command partially (for smooth interpolation at slow speeds)
     */
    executeCommandPartial(command, progress) {
        if (command.type !== 'move') return;

        // Convert G-code coordinates to Babylon.js coordinates
        const from = new BABYLON.Vector3(
            command.from.x,
            command.from.z,
            command.from.y
        );
        const to = new BABYLON.Vector3(
            command.to.x,
            command.to.z,
            command.to.y
        );

        // Interpolate position
        const currentPos = BABYLON.Vector3.Lerp(from, to, progress);

        this.meetFailures(command);

        // Move print head smoothly
        this.moveHead(currentPos.x, currentPos.y, currentPos.z);

        if (this.cut !== null) this.cutAt(null);

        // Show partial extrusion if extruding
        if (command.extruding) {
            if (!this.currentSegment.length) this.startSegment(command);
            this.isRetracted = false;
            if (command.drawn) {
                this.layDrawn(command, progress);
                this.updateLineMesh();
                return;
            }

            // Add incremental line segment (only the new portion since last update)
            if (this.useLineRendering && progress > 0.01) { // Start showing at 1% progress
                // Use last position or start of command
                const segmentFrom = this.lastInterpolatedPosition || from;
                const segmentTo = currentPos.clone();

                // Only add if there's actual movement
                const distance = BABYLON.Vector3.Distance(segmentFrom, segmentTo);

                if (distance > 0.005) { // Very small threshold for smooth appearance
                    // If starting a new segment, add the starting point
                    if (this.currentSegment.length === 0) {
                        this.currentSegment.push(segmentFrom.clone());
                        this.totalPointCount++;
                    }
                    // Add the current position
                    this.currentSegment.push(segmentTo);
                    this.totalPointCount++;

                    // Update mesh immediately for smooth appearance at slow speeds
                    this.updateLineMesh();

                    // Track this position for next frame
                    this.lastInterpolatedPosition = segmentTo;
                }
            }
        } else {
            this.isRetracted = true;
            // Reset interpolation position for travel moves
            this.lastInterpolatedPosition = null;
        }
    }

    /**
     * Execute a single G-code command
     */
    executeCommand(command) {
        if (command.type !== 'move') return;

        // Convert G-code coordinates to Babylon.js coordinates
        // G-code: X=right, Y=back, Z=up
        // Babylon: X=right, Y=up, Z=back
        const from = new BABYLON.Vector3(
            command.from.x,
            command.from.z,
            command.from.y
        );
        const to = new BABYLON.Vector3(
            command.to.x,
            command.to.z,
            command.to.y
        );
        if (command.extruding && this.overhangLayers.length && (this._printedZ === null || to.y > this._printedZ + 1e-6)) {
            this._printedZ = to.y;
            this._updateOverhangVisibility();
        }

        this.meetFailures(command);
        if (!this.isQuickPrinting) this.moveHead(to.x, to.y, to.z);
        if (this.cut !== null) this.cutAt(null);
        if (command.extruding && !this.currentSegment.length) this.startSegment(command);

        // Only create geometry when extruding
        if (command.extruding) {
            this.isRetracted = false;

            if (command.drawn) {
                this.layDrawn(command, 1);
                if (!this.isQuickPrinting && this.speed < 50) this.updateLineMesh();
            } else if (this.useLineRendering || this.failures) {
                // For line rendering, add to current segment
                this.addLineSegment(from, to, command.layer, true);
            } else {
                // For cylinder rendering
                this.createExtrusionGeometry(from, to, command.layer);
            }
        } else {
            this.isRetracted = true;

            // Freeze the completed segment immediately as static 3D tube
            if ((this.useLineRendering || this.failures) && this.currentSegment.length > 1) {
                const segmentCopy = this.takeSegment();
                this.allPathSegments.push(segmentCopy); // Keep permanent copy for final render
                // During quickPrint, skip per-segment freezing — geometry is built in bulk at the end
                if (!this.isQuickPrinting) {
                    this.freezeSegment(segmentCopy);
                }
                this.currentSegment = [];
                this.lastSegmentCount = 0; // Reset so next updateLineMesh knows to rebuild
            } else if (this.currentSegment.length) {
                this.currentSegment = []; // a loose bit too short to draw, or the next line would start from it
            }
        }
    }

    /**
     * Create geometry for extruded filament
     */
    createExtrusionGeometry(from, to, layer, isExtruding = true) {
        const distance = BABYLON.Vector3.Distance(from, to);
        if (distance < 0.01) return; // Skip tiny movements

        // Skip some segments based on simplification level
        if (this.simplificationLevel > 1.0 && Math.random() > (1.0 / this.simplificationLevel)) {
            return;
        }

        if (this.useLineRendering) {
            // FAST: Use line rendering (batched)
            this.addLineSegment(from, to, layer, isExtruding);
        } else {
            // SLOW: Use cylinder meshes (original method)
            this.createCylinderGeometry(from, to, layer);
        }
    }

    /**
     * Add line segment (ULTRA FAST - single mesh approach)
     * Only called when extruding
     */
    // Sides of the tube drawn for one printed line. Walls come through as
    // loops of many points and are what you see, so they get round tubes:
    // overlapping 0.2 mm apart they read as a modern print's fine ridges. With
    // three sides every wall was a stack of triangles that caught the light in
    // stripes. Infill comes through as two-point moves hidden inside, and stays
    // at three sides, which keeps big prints fast.
    tubeSides(segment) {
        if (segment.loose) return 5;
        return segment.length > 2 && !segment.inside ? 8 : 3;
    }

    startSegment({ part, layer, loose, index, to }) {
        this.currentSegment.inside = part !== 'wall';
        this.currentSegment.layer = layer;
        this.currentSegment.loose = loose;
        this.currentSegment.index = index;
        this.currentSegment.height = to.z; // where the printer thinks it is; a line that sagged lies lower
    }

    /** Works out what will go wrong, once, as a print starts. The page supplies onPlan. */
    planPrint() {
        if (this.currentCommandIndex !== 0) return;
        // The last print of this slice may have gone wrong, and this one may be set not to
        for (const c of this.commands) { delete c.drawn; delete c.loose; }
        this.failures = this.onPlan ? this.onPlan(this.commands) : null;
    }

    /** What goes wrong at this command, just before it prints. */
    meetFailures(command) {
        if (!this.failures || !command.extruding) return;
        if (!command.loose) this.strandTo = null;
        this.bendTo(command.to.z);
        const { events, warps } = this.failures;
        for (const f of [...events, ...warps]) {
            if (f.at > command.index || this.met.has(f)) continue;
            this.met.add(f);
            if (f.kind === 'loose') this.partFalls(f);
            if (this.onFailure) this.onFailure(f);
        }
    }

    /** Plastic that did not land where it was sent. t is how much of the command is done. */
    layDrawn(command, t) {
        const seg = this.currentSegment, pts = command.drawn;
        if (this.drawing !== command) { this.drawing = command; this.drawnFrom = seg.length; }
        seg.length = this.drawnFrom; // the last frame's go at this same command
        const end = (pts.length - 1) * t;
        for (let i = 0; i <= end; i++) seg.push(new BABYLON.Vector3(pts[i].x, pts[i].z, pts[i].y));
        const i = Math.floor(end), part = end - i;
        if (part > 0.01) {
            const a = pts[i], b = pts[i + 1];
            seg.push(new BABYLON.Vector3(a.x + (b.x - a.x) * part, a.z + (b.z - a.z) * part, a.y + (b.y - a.y) * part));
        }
        this.lastSegmentCount = -1;
        if (command.loose && !this.isQuickPrinting) this.strandTo = seg[seg.length - 1];
    }

    /**
     * Corners lift while the next layers go on. The nozzle keeps to its flat layers and squashes
     * the plastic thinner where the part has come up, so the bottom curls and the top stays level.
     */
    bendTo(z) {
        const from = this.bentTo;
        if (from !== null && z <= from) return;
        this.bentTo = z;
        const { warps } = this.failures;
        if (from === null || !warps.length || from >= WARP_HEIGHT) return;
        const steps = warps.map(w => ({ w, by: w.lift * (Math.min(WARP_HEIGHT, w.top, z) - Math.min(WARP_HEIGHT, w.top, from)) / WARP_HEIGHT }));
        const rise = (x, y) => this.peel(steps, x, y);
        for (const segment of this.allPathSegments) for (const p of segment) p.y += rise(p.x, p.z);
        for (const mesh of this.frozenMeshes) {
            const at = mesh.getVerticesData(BABYLON.VertexBuffer.PositionKind);
            for (let i = 0; i < at.length; i += 3) at[i + 1] += rise(at[i], at[i + 2]);
            mesh.setVerticesData(BABYLON.VertexBuffer.PositionKind, at, false);
        }
    }

    /** How far a lift of `by` at the ends of a warped part raises the plastic at x, y. */
    peel(steps, x, y) {
        for (const { w, by } of steps) {
            const dx = x - w.x, dy = y - w.y;
            if (Math.abs(dx * w.ux + dy * w.uy) > w.halfLong || Math.abs(dy * w.ux - dx * w.uy) > w.halfShort) continue;
            const peeled = Math.min(1, Math.hypot(dx, dy) / w.far) - STUCK;
            return peeled <= 0 ? 0 : by * (peeled / (1 - STUCK)) ** 2;
        }
        return 0;
    }

    /** A part has come off the plate: it gets a mesh of its own, and tips over. */
    partFalls({ members, tip }) {
        this.settleFalling();
        // The line being drawn belongs to the part as it stood
        if (this.currentSegment.length > 1) this.allPathSegments.push(this.takeSegment());
        this.currentSegment = [];
        this.lastInterpolatedPosition = null;
        this.updateLineMesh();
        const gone = [], kept = [];
        for (const segment of this.allPathSegments) {
            if (!members[segment.index]) { kept.push(segment); continue; }
            for (const p of segment) {
                const q = tipPoint(tip, p.x, p.z, p.y);
                p.set(q.x, q.z, q.y);
            }
            gone.push(segment);
        }
        if (this.isQuickPrinting) return;
        for (const mesh of this.frozenMeshes) mesh.dispose();
        const still = this.meshOf(kept), mesh = this.meshOf(gone);
        this.frozenMeshes = still ? [still] : [];
        if (!mesh) return;
        // Built lying down and swung up to where it stood. Falling is that swing let go.
        mesh.unfreezeWorldMatrix();
        this.falling = { mesh, tip, time: 0 };
        this.poseFalling(0);
    }

    poseFalling(part, { mesh, tip } = this.falling) {
        const pivot = new BABYLON.Vector3(tip.px + tip.dx * tip.slide, 0, tip.py + tip.dy * tip.slide);
        const turn = BABYLON.Quaternion.RotationAxis(new BABYLON.Vector3(tip.dy, 0, -tip.dx), tip.angle * (part - 1));
        mesh.rotationQuaternion = turn;
        mesh.position = pivot.subtract(pivot.applyRotationQuaternion(turn));
        mesh.position.x -= tip.dx * tip.slide * (1 - part);
        mesh.position.z -= tip.dy * tip.slide * (1 - part);
        mesh.position.y -= tip.up * (1 - part);
        mesh.computeWorldMatrix(true);
    }

    moveFalling(dt) {
        if (!this.falling) return;
        this.falling.time += dt;
        const t = this.falling.time / 0.6;
        if (t < 1) { this.poseFalling(t * t); return; }
        this.settleFalling();
        if (this.onLanded) this.onLanded();
    }

    /** Lying where it fell, it is print like any other. */
    settleFalling() {
        if (!this.falling) return;
        const { mesh } = this.falling;
        this.poseFalling(1);
        mesh.freezeWorldMatrix();
        this.falling = null;
        this.frozenMeshes.push(mesh);
    }

    takeSegment() {
        const copy = [...this.currentSegment];
        copy.inside = this.currentSegment.inside;
        for (const key of ['layer', 'loose', 'index', 'height']) copy[key] = this.currentSegment[key];
        this.drawing = null;
        return copy;
    }

    /** What a tube needs to be hidden later: its height and how much of the mesh it is. */
    tubeRecord(tube, segment) {
        return { spans: [[segment.height, tube.getTotalIndices()]] };
    }

    makePlastic(name, color) {
        const mat = new BABYLON.StandardMaterial(name, this.scene);
        mat.diffuseColor = color.clone();
        mat.emissiveColor = color.scale(1 - this.lightingSettings.detailLevel);
        mat.specularColor = new BABYLON.Color3(0, 0, 0);
        mat.backFaceCulling = false;
        mat.freeze();
        return mat;
    }

    /** Material for a finished line. Rainbow colors go on the tube, so that merging keeps them. */
    plasticFor(tube, segment) {
        if (!this.rainbowMode) {
            if (!this.frozenMaterial) this.frozenMaterial = this.makePlastic('frozenPrintMat', this.lockedPrintColor || this.filamentColor);
            return this.frozenMaterial;
        }
        this.paint(tube, this.getLayerColor(segment.layer || 0));
        if (!this.rainbowMaterial) this.rainbowMaterial = this.makePlastic('rainbowPrintMat', BABYLON.Color3.White());
        return this.rainbowMaterial;
    }

    paint(tube, { r, g, b }) {
        const colors = new Float32Array(tube.getTotalVertices() * 4);
        for (let i = 0; i < colors.length; i += 4) colors.set([r, g, b, 1], i);
        tube.setVerticesData(BABYLON.VertexBuffer.ColorKind, colors);
    }

    /** One mesh from many finished lines. With any rainbow among them, the plain ones are painted too. */
    mergePlastic(meshes) {
        const spans = this.joinSpans(meshes);
        const painted = m => m.isVerticesDataPresent(BABYLON.VertexBuffer.ColorKind);
        const rainbow = meshes.some(painted);
        if (rainbow) {
            for (const m of meshes) if (!painted(m)) this.paint(m, this.lockedPrintColor || this.filamentColor);
        }
        const merged = BABYLON.Mesh.MergeMeshes(meshes, true, true);
        if (!merged) return null;
        merged.material = rainbow ? this.rainbowMaterial : this.frozenMaterial;
        merged.renderingGroupId = 1;
        merged.isPickable = false;
        merged.freezeWorldMatrix();
        merged.metadata = spans;
        return merged;
    }

    dropSharedMaterials() {
        if (this.rainbowMaterial) this.rainbowMaterial.dispose();
        this.rainbowMaterial = null;
    }

    /** Merging keeps the order the tubes come in, so their spans simply follow on. */
    joinSpans(meshes) {
        return { spans: meshes.flatMap(m => m.metadata.spans) };
    }

    /** How many layers have plastic on them. */
    layersPrinted() {
        if (!this.frozenMeshes.length && !this.mergedMeshes.length && !this.printedGeometry.length) return 0;
        const last = this.commands[this.currentCommandIndex - 1];
        return last ? Math.min(last.layer, this.layerTops.length) : 0;
    }

    /**
     * cutAt hides the end of a mesh's list, so the list has to run from the bottom up. A part that
     * fell joins it after the spaghetti, and a second part starts again from the plate.
     */
    sortByHeight(mesh) {
        const spans = mesh.metadata.spans;
        if (spans.every(([y], i) => !i || y >= spans[i - 1][0])) return;
        const from = mesh.getIndices(), to = new Uint32Array(from.length);
        const parts = [];
        let start = 0;
        for (const span of spans) {
            parts.push({ span, start });
            start += span[1];
        }
        parts.sort((a, b) => a.span[0] - b.span[0]);
        let at = 0;
        for (const { span, start } of parts) {
            for (let i = 0; i < span[1]; i++) to[at++] = from[start + i];
        }
        mesh.setIndices(to);
        mesh.metadata.spans = parts.map(p => p.span);
    }

    /** Look inside: show only the first `layers` layers. null brings it all back. */
    cutAt(layers) {
        this.stopLapse();
        if (layers === this.cut) return;
        this.settleFalling();
        const opening = this.cut === null && layers !== null;
        this.showLayers(layers);
        if (opening) {
            // The inside only shows from above.
            const to = this.viewFor('close');
            if (this.viewMode === 'close') {
                to.radius = this.camera.radius;
                to.alpha = this.camera.alpha;
            }
            to.beta = Math.min(this.camera.beta, 0.75);
            this.viewMode = 'close';
            if (this.onViewChange) this.onViewChange('close');
            this.startViewMove(to);
        }
    }

    showLayers(layers) {
        this.cut = layers;
        const top = layers === null ? Infinity : (this.layerTops[layers - 1] || 0) + 1e-3;
        for (const mesh of [...this.frozenMeshes, ...this.mergedMeshes]) {
            if (layers !== null) this.sortByHeight(mesh);
            let count = 0;
            for (const [y, n] of mesh.metadata.spans) if (y <= top) count += n;
            mesh.subMeshes[0].indexCount = count;
            mesh.isVisible = count > 0;
        }
        for (const mesh of this.printedGeometry) mesh.isVisible = mesh.position.y <= top;
        if (this.lineMesh) this.lineMesh.isVisible = layers === null;
        this._updateOverhangVisibility();
    }

    isFinished() {
        return this.commands.length > 0 && this.currentCommandIndex >= this.commands.length
            && !this.isPlaying && !this.isQuickPrinting && this.layersPrinted() > 1;
    }

    /**
     * Plays the finished print again, a picture for each layer. What went wrong goes wrong again
     * at its own layer: a part that fell stands until then, and corners lift as they did.
     */
    startLapse(seconds) {
        this.stopLapse();
        if (!this.isFinished()) return false;
        this.cutAt(null);
        const { events = [], warps = [] } = this.failures || {};
        const fell = events.filter(e => e.kind === 'loose');
        const falls = [];
        if (fell.length) {
            // Each part that fell needs a mesh of its own to stand up again
            const lines = new Map([[null, []], ...fell.map(e => [e, []])]);
            for (const s of this.allPathSegments) lines.get(fell.find(e => e.members[s.index]) || null).push(s);
            for (const mesh of this.frozenMeshes) mesh.dispose();
            this.frozenMeshes = [];
            for (const [e, segments] of lines) {
                const mesh = this.meshOf(segments);
                if (!mesh) continue;
                this.frozenMeshes.push(mesh);
                if (!e) continue;
                mesh.unfreezeWorldMatrix();
                falls.push({ mesh, tip: e.tip, layer: e.layer });
            }
        }
        const flat = !warps.length ? [] : this.frozenMeshes.filter(m => !falls.some(f => f.mesh === m))
            .map(mesh => ({ mesh, at: mesh.getVerticesData(BABYLON.VertexBuffer.PositionKind).slice() }));
        const { park, aside = park } = this.body.style;
        this.lapse = { seconds, time: 0, layer: 0, falls, flat, warps, aside, all: this.layerTops.length };
        // The camera goes straight to where the last picture is taken from
        this.lapseHead(this.lapse.all);
        this.followPrint();
        if (this._viewMove) this.jumpToView(this._viewMove.to);
        this._viewMove = null;
        this.showLapse(1);
        return true;
    }

    /** Beside the print, just above the layer it has finished. */
    lapseHead(layer) {
        const { aside } = this.lapse;
        this.body.aim(aside.x, this.layerTops[layer - 1] + 1, aside.z);
        this.body.pos.copyFrom(this.body.target);
        this.body.eased.copyFrom(this.body.target);
        this.body.place();
    }

    showLapse(layer) {
        const lapse = this.lapse;
        lapse.layer = layer;
        this.lapseHead(layer);
        this.showLayers(layer < lapse.all ? layer : null);
        for (const f of lapse.falls) this.poseFalling(layer < f.layer ? 0 : 1, f);
        this.liftTo(lapse, this.layerTops[layer - 1]);
        if (this.onLapse) this.onLapse(layer);
    }

    /** Takes back the lift that came after height z. */
    liftTo(lapse, z) {
        if (!lapse.flat.length || lapse.lifted === Math.min(z, WARP_HEIGHT)) return;
        lapse.lifted = Math.min(z, WARP_HEIGHT);
        const steps = lapse.warps.map(w => {
            const most = Math.min(WARP_HEIGHT, w.top);
            return { w, by: w.lift * (Math.min(most, z) - most) / WARP_HEIGHT };
        });
        for (const { mesh, at } of lapse.flat) {
            const now = at.slice();
            for (let i = 0; i < now.length; i += 3) now[i + 1] += this.peel(steps, now[i], now[i + 2]);
            mesh.setVerticesData(BABYLON.VertexBuffer.PositionKind, now, false);
        }
    }

    moveLapse(dt) {
        const lapse = this.lapse;
        if (!lapse) return;
        lapse.time += Math.min(dt, 0.25);
        const layer = Math.min(lapse.all, 1 + Math.floor(lapse.time / lapse.seconds * lapse.all));
        if (layer !== lapse.layer) this.showLapse(layer);
        // Time to look at the finished print, which is also the last thing in a saved video
        if (lapse.time > lapse.seconds + 1.5) this.stopLapse(true);
    }

    stopLapse(done = false) {
        const lapse = this.lapse;
        if (!lapse) return;
        this.showLayers(null);
        for (const f of lapse.falls) { this.poseFalling(1, f); f.mesh.freezeWorldMatrix(); }
        this.liftTo(lapse, Infinity);
        this.lapse = null;
        this.parkHead(true);
        this.followPrint();
        if (this.onLapse) this.onLapse(null, done);
    }

    addLineSegment(from, to, layer) {
        // If starting a new segment (after travel move), add the starting point
        if (this.currentSegment.length === 0) {
            this.currentSegment.push(from.clone());
            this.totalPointCount++;
        }
        // Add the end point to continue the segment
        this.currentSegment.push(to.clone());
        this.totalPointCount++;

        // Skip mesh updates during quick print - we'll do it once at the end
        if (this.isQuickPrinting) {
            return;
        }

        this.updateCounter++;

        // Since updateLineMesh() only renders the current segment (one tube),
        // the cost per update is constant regardless of print complexity.
        // Throttle based purely on speed to avoid unnecessary recreation.
        let updateInterval;
        if (this.speed <= 1) {
            updateInterval = 0; // Immediate - smooth appearance at slow speeds
        } else if (this.speed < 10) {
            updateInterval = 3;
        } else if (this.speed < 50) {
            updateInterval = 10;
        } else {
            updateInterval = 20;
        }

        if (updateInterval === 0 || this.updateCounter >= updateInterval) {
            this.updateLineMesh();
            this.updateCounter = 0;
        }
    }

    /**
     * Freeze old geometry into a static mesh
     * Takes the oldest segments, creates a permanent mesh, then removes them from active segments
     * OPTIMIZED: More aggressive freezing with simpler geometry
     */
    freezeOldGeometry() {
        if (this.pathSegments.length <= this.maxActiveSegments) return;

        // OPTIMIZATION: Freeze more segments at once to reduce frozen mesh count
        const segmentsToFreeze = Math.max(
            this.pathSegments.length - this.maxActiveSegments,
            Math.floor(this.maxActiveSegments / 2) // Freeze at least half of max at a time
        );

        // Take the oldest segments
        const oldSegments = this.pathSegments.splice(0, segmentsToFreeze);

        // Decrement totalPointCount for the removed segments
        for (let i = 0; i < oldSegments.length; i++) {
            this.totalPointCount -= oldSegments[i].length;
        }

        const radius = this.lineThickness / 2;

        // Create a CLONED material for frozen geometry to prevent color changes
        // This ensures frozen geometry keeps its color even if printMaterial changes later
        const frozenMaterial = new BABYLON.StandardMaterial(`frozen_material_${this.frozenMeshes.length}`, this.scene);
        const baseColor = this.printMaterial.diffuseColor.clone();
        frozenMaterial.diffuseColor = baseColor;
        // Use emissive from lighting settings for better layer visibility
        const emissiveStrength = 1 - this.lightingSettings.detailLevel;
        frozenMaterial.emissiveColor = new BABYLON.Color3(
            baseColor.r * emissiveStrength,
            baseColor.g * emissiveStrength,
            baseColor.b * emissiveStrength
        );
        frozenMaterial.specularColor = new BABYLON.Color3(0, 0, 0);
        frozenMaterial.backFaceCulling = false;
        frozenMaterial.freeze();

        // Create tubes for these segments
        const tubeMeshes = [];
        for (let i = 0; i < oldSegments.length; i++) {
            const segment = oldSegments[i];
            if (segment.length < 2) continue;

            const tube = BABYLON.MeshBuilder.CreateTube(`frozen_segment_${this.frozenMeshes.length}_${i}`, {
                path: segment,
                radius: radius,
                tessellation: this.tubeSides(segment),
                cap: BABYLON.Mesh.NO_CAP,
                updatable: false
            }, this.scene);

            tube.material = frozenMaterial; // Use cloned material instead of shared one
            tubeMeshes.push(tube);
        }

        // Merge into a single frozen mesh
        if (tubeMeshes.length > 0) {
            const frozenMesh = BABYLON.Mesh.MergeMeshes(
                tubeMeshes,
                true,  // disposeSource
                true,  // allow32BitsIndices
                undefined,
                false,
                true
            );

            if (frozenMesh) {
                frozenMesh.renderingGroupId = 1;
                frozenMesh.isPickable = false; // Don't allow selecting printed geometry
                frozenMesh.freezeWorldMatrix(); // Optimize - this geometry won't move

                // OPTIMIZATION: If we have too many frozen meshes, merge them together
                this.frozenMeshes.push(frozenMesh);

                if (this.frozenMeshes.length > 10) {
                    this.mergeFrozenMeshes();
                }
            }
        }
    }

    /**
     * Freeze a single completed segment immediately into a static tube mesh.
     * Called when a travel move breaks the current segment.
     * This is the key performance optimization: completed segments are frozen once
     * and never rebuilt, so updateLineMesh() only ever renders the current segment.
     */
    freezeSegment(segment) {
        if (!segment || segment.length < 2) return;

        const radius = this.lineThickness / 2;

        try {
            const tube = BABYLON.MeshBuilder.CreateTube(`frozenSeg_${this.frozenMeshes.length}`, {
                path: segment,
                radius: radius,
                tessellation: this.tubeSides(segment),
                cap: BABYLON.Mesh.NO_CAP,
                updatable: false
            }, this.scene);
            tube.material = this.plasticFor(tube, segment);
            tube.renderingGroupId = 1;
            tube.isPickable = false;
            tube.freezeWorldMatrix();
            tube.metadata = this.tubeRecord(tube, segment);

            this.frozenMeshes.push(tube);

            // Merge frozen meshes periodically to reduce draw calls
            if (this.frozenMeshes.length > 15) {
                this.mergeFrozenMeshes();
            }
        } catch (e) {
            // Skip invalid segments (e.g., duplicate points)
        }
    }

    /**
     * Merge multiple frozen meshes into fewer meshes
     * OPTIMIZATION: Reduce draw calls by consolidating frozen geometry
     */
    mergeFrozenMeshes() {
        if (this.frozenMeshes.length <= 5) return;
        const merged = this.mergePlastic(this.frozenMeshes);
        if (merged) this.frozenMeshes = [merged];
    }

    /**
     * Build all geometry from allPathSegments synchronously.
     * Used by quickPrint and save/restore to avoid per-segment freezeSegment overhead.
     * Pauses the render loop so no intermediate frames are shown — the complete model
     * appears all at once when done.
     */
    _bulkBuildGeometry(onComplete) {
        const segments = this.allPathSegments;
        if (!segments || segments.length === 0) {
            if (onComplete) onComplete();
            return;
        }

        // Pause rendering so the model doesn't visibly build up layer by layer
        this.engine.stopRenderLoop();
        const merged = this.meshOf(segments);
        if (merged) this.frozenMeshes.push(merged);

        // Resume rendering — model appears all at once
        this.startRenderLoop();

        if (onComplete) onComplete();
    }

    /** One mesh of these printed lines, or null when there are none. */
    meshOf(segments) {
        const radius = this.lineThickness / 2;
        const tubeMeshes = [];

        for (let i = 0; i < segments.length; i++) {
            const segment = segments[i];
            if (!segment || segment.length < 2) continue;

            try {
                const tube = BABYLON.MeshBuilder.CreateTube(`bulk_${i}`, {
                    path: segment,
                    radius: radius,
                    tessellation: this.tubeSides(segment),
                    cap: BABYLON.Mesh.NO_CAP,
                    updatable: false
                }, this.scene);
                tube.material = this.plasticFor(tube, segment);
                tube.renderingGroupId = 1;
                tube.isPickable = false;
                tube.freezeWorldMatrix();
                tube.metadata = this.tubeRecord(tube, segment);
                tubeMeshes.push(tube);
            } catch (e) {
                // Skip invalid segments
            }
        }

        return tubeMeshes.length ? this.mergePlastic(tubeMeshes) : null;
    }

    /**
     * Update the active tube mesh for the current in-progress segment only
     * OPTIMIZED: Only renders ONE segment (currentSegment) as a single tube.
     * Completed segments are frozen immediately via freezeSegment(), so this
     * method never has to rebuild accumulated geometry.
     */
    updateLineMesh() {
        // Only render the current in-progress segment
        if (this.currentSegment.length < 2) {
            if (this.lineMesh) {
                this.lineMesh.dispose();
                this.lineMesh = null;
            }
            return;
        }

        // Skip if nothing changed (same point count = no new points added)
        const segLen = this.currentSegment.length;
        if (this.lineMesh && segLen === this.lastSegmentCount) {
            return;
        }
        this.lastSegmentCount = segLen;

        // Dispose old active tube (we recreate one small tube — very fast)
        if (this.lineMesh) {
            this.lineMesh.dispose();
            this.lineMesh = null;
        }

        const radius = this.lineThickness / 2;
        const colorToUse = this.lockedPrintColor || this.filamentColor;
        const emissiveStrength = 1 - this.lightingSettings.detailLevel;

        // Create or reuse the active material (one allocation for entire print)
        if (!this.activeMaterial) {
            this.activeMaterial = new BABYLON.StandardMaterial("activePrintMat", this.scene);
            this.activeMaterial.specularColor = new BABYLON.Color3(0, 0, 0);
            this.activeMaterial.backFaceCulling = false;
        }

        // Update color on the cached material
        if (this.rainbowMode) {
            const layerColor = this.getLayerColor(this.currentSegment.layer || 0);
            this.activeMaterial.diffuseColor = layerColor;
            this.activeMaterial.emissiveColor = new BABYLON.Color3(
                layerColor.r * emissiveStrength,
                layerColor.g * emissiveStrength,
                layerColor.b * emissiveStrength
            );
        } else {
            this.activeMaterial.diffuseColor = colorToUse.clone();
            this.activeMaterial.emissiveColor = new BABYLON.Color3(
                colorToUse.r * emissiveStrength,
                colorToUse.g * emissiveStrength,
                colorToUse.b * emissiveStrength
            );
        }

        // Create a single tube for just the current segment
        try {
            this.lineMesh = BABYLON.MeshBuilder.CreateTube("activePrint", {
                path: this.currentSegment,
                radius: radius,
                tessellation: this.tubeSides(this.currentSegment),
                cap: BABYLON.Mesh.NO_CAP,
                updatable: false
            }, this.scene);
            this.lineMesh.material = this.activeMaterial;
            this.lineMesh.renderingGroupId = 1;
            this.lineMesh.isPickable = false;
        } catch (e) {
            // Invalid path (e.g., duplicate points) — skip
            this.lineMesh = null;
        }
    }

    /**
     * Perform final high-quality render after print completes
     * This re-renders all geometry with higher tessellation and capped ends
     * to match the preview quality and give a more realistic printed look
     */
    finalQualityRender() {
        // Use allPathSegments which contains ALL segments (not cleared during freezing)
        const allSegments = [...this.allPathSegments];
        // Also add current segment if it has points
        if (this.currentSegment.length > 1) {
            allSegments.push([...this.currentSegment]);
        }

        if (allSegments.length === 0) return;

        // Dispose existing active tube
        if (this.lineMesh) {
            this.lineMesh.dispose();
            this.lineMesh = null;
        }

        // Dispose frozen meshes (meshes only — handle materials carefully)
        this.frozenMeshes.forEach(mesh => {
            if (mesh) {
                // Only dispose rainbow-specific materials, not the shared frozenMaterial
                if (mesh.material && mesh.material !== this.frozenMaterial && mesh.material !== this.activeMaterial) {
                    mesh.material.dispose();
                }
                mesh.dispose();
            }
        });
        this.frozenMeshes = [];

        // Dispose the shared frozen material and active material
        if (this.frozenMaterial) {
            this.frozenMaterial.dispose();
            this.frozenMaterial = null;
        }
        if (this.activeMaterial) {
            this.activeMaterial.dispose();
            this.activeMaterial = null;
        }

        // Use locked color or current filament color
        const colorToUse = this.lockedPrintColor || this.filamentColor;
        const radius = this.lineThickness / 2;

        // Calculate emissive from lighting settings
        const emissiveStrength = 1 - this.lightingSettings.detailLevel;

        // Create high-quality material
        const finalMaterial = new BABYLON.StandardMaterial("finalPrintMaterial", this.scene);
        finalMaterial.diffuseColor = colorToUse.clone();
        finalMaterial.emissiveColor = new BABYLON.Color3(
            colorToUse.r * emissiveStrength,
            colorToUse.g * emissiveStrength,
            colorToUse.b * emissiveStrength
        );
        finalMaterial.specularColor = new BABYLON.Color3(0, 0, 0);
        finalMaterial.backFaceCulling = false;

        // Create high-quality tubes with capped ends
        const tubeMeshes = [];
        for (let i = 0; i < allSegments.length; i++) {
            const segment = allSegments[i];
            if (segment.length < 2) continue;

            try {
                const tube = BABYLON.MeshBuilder.CreateTube(`final_segment_${i}`, {
                    path: segment,
                    radius: radius,
                    tessellation: 6,  // Higher quality (hexagonal cross-section)
                    cap: BABYLON.Mesh.CAP_ALL,  // Capped ends for solid look
                    updatable: false
                }, this.scene);
                tube.material = finalMaterial;
                tubeMeshes.push(tube);
            } catch (e) {
                // Skip invalid segments
            }
        }

        // Merge all tubes into one mesh for performance
        if (tubeMeshes.length > 0) {
            if (tubeMeshes.length === 1) {
                this.lineMesh = tubeMeshes[0];
            } else {
                this.lineMesh = BABYLON.Mesh.MergeMeshes(
                    tubeMeshes,
                    true,   // disposeSource
                    true,   // allow32BitsIndices
                    undefined,
                    false,  // subdivideWithSubMeshes
                    true    // multiMultiMaterial
                );
                if (this.lineMesh) {
                    this.lineMesh.material = finalMaterial;
                }
            }

            if (this.lineMesh) {
                this.lineMesh.renderingGroupId = 1;
                this.lineMesh.isPickable = false;
            }
        }
    }

    /**
     * Get color for layer (rainbow effect)
     */
    getLayerColor(layer) {
        const hue = (layer * 20) % 360;
        const rgb = this.hslToRgb(hue, 70, 60);
        return new BABYLON.Color3(rgb.r, rgb.g, rgb.b);
    }

    /**
     * Create cylinder geometry (SLOW but looks better)
     */
    createCylinderGeometry(from, to, layer) {
        // Force merge if too much geometry
        if (this.printedGeometry.length > this.maxGeometryCount) {
            this.mergeLayers(Math.max(0, layer - 10), layer);
        }

        const distance = BABYLON.Vector3.Distance(from, to);
        const cylinder = BABYLON.MeshBuilder.CreateCylinder("extrusion", {
            height: distance,
            diameter: this.lineThickness,
            tessellation: 6
        }, this.scene);

        const midpoint = BABYLON.Vector3.Center(from, to);
        cylinder.position = midpoint;

        const direction = to.subtract(from).normalize();
        const up = new BABYLON.Vector3(0, 1, 0);
        if (Math.abs(direction.y) < 0.99) {
            const axis = BABYLON.Vector3.Cross(up, direction).normalize();
            const angle = Math.acos(BABYLON.Vector3.Dot(up, direction));
            cylinder.rotate(axis, angle, BABYLON.Space.WORLD);
        }

        cylinder.material = this.plasticFor(cylinder, { layer });
        cylinder.renderingGroupId = 1;
        cylinder.isPickable = false; // Don't allow selecting printed geometry

        cylinder.metadata = { layer, spans: [[midpoint.y, cylinder.getTotalIndices()]] };
        this.printedGeometry.push(cylinder);
    }

    /**
     * Merge layers into single mesh for performance
     */
    mergeLayers(startLayer, endLayer) {
        const meshesToMerge = this.printedGeometry.filter(mesh => {
            const layer = mesh.metadata?.layer || 0;
            return layer >= startLayer && layer < endLayer;
        });

        if (meshesToMerge.length === 0) return;

        const merged = this.mergePlastic(meshesToMerge);

        if (merged) {
            merged.name = `merged_layers_${startLayer}_${endLayer}`;
            this.mergedMeshes.push(merged);

            // Remove original meshes from tracking
            this.printedGeometry = this.printedGeometry.filter(
                mesh => !meshesToMerge.includes(mesh)
            );
        }
    }

    /**
     * Convert HSL to RGB color
     */
    hslToRgb(h, s, l) {
        h = h / 360;
        s = s / 100;
        l = l / 100;

        let r, g, b;

        if (s === 0) {
            r = g = b = l;
        } else {
            const hue2rgb = (p, q, t) => {
                if (t < 0) t += 1;
                if (t > 1) t -= 1;
                if (t < 1/6) return p + (q - p) * 6 * t;
                if (t < 1/2) return q;
                if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
                return p;
            };

            const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
            const p = 2 * l - q;
            r = hue2rgb(p, q, h + 1/3);
            g = hue2rgb(p, q, h);
            b = hue2rgb(p, q, h - 1/3);
        }

        return new BABYLON.Color3(r, g, b);
    }

    /**
     * Toggle visibility of printer components
     */
    togglePrintHead(visible) {
        this.headVisible = visible;
        this.applyVisibility();
    }

    togglePrinterBody(visible) {
        this.bodyVisible = visible;
        this.applyVisibility();
    }

    toggleBuildPlate(visible) {
        this.bedVisible = visible;
        this.applyVisibility();
    }

    /**
     * Start render loop
     * OPTIMIZED: Adaptive frame rate based on complexity
     */
    startRenderLoop() {
        // Active geometry is always just one small tube (currentSegment),
        // frozen geometry is GPU-cached and cheap to render.
        // No adaptive throttling needed — always render at full speed.
        this.engine.runRenderLoop(() => {
            this.scene.render();
        });
    }

    /**
     * Set playback speed
     */
    setSpeed(speed) {
        this.speed = speed;
        // Reset accumulator when speed changes to prevent lag
        // This ensures speed changes are immediate
        this.frameAccumulator = 0;
    }

    /**
     * Set simplification level for geometry
     */
    setSimplificationLevel(level) {
        this.simplificationLevel = level;
    }

    /**
     * Set layer merge interval
     */
    setLayerMergeInterval(interval) {
        this.layerMergeInterval = interval;
    }

    /**
     * Set filament color from hex string
     */
    setFilamentColor(hex) {
        // Remove # if present
        hex = hex.replace('#', '');

        // Convert hex to RGB (0-1 range)
        const r = parseInt(hex.substring(0, 2), 16) / 255;
        const g = parseInt(hex.substring(2, 4), 16) / 255;
        const b = parseInt(hex.substring(4, 6), 16) / 255;

        this.filamentColor = new BABYLON.Color3(r, g, b);
        this.body.setFilament(this.filamentColor);
    }

    /**
     * Get current progress
     */
    getProgress() {
        if (this.commands.length === 0) return 0;
        return (this.currentCommandIndex / this.commands.length) * 100;
    }

    /**
     * Quick print - render final result in batches
     */
    quickPrint(onComplete) {
        if (!this.commands || this.commands.length === 0) return;

        // Process all commands without animation
        this.clearPrint();
        this.currentCommandIndex = 0;
        this.planPrint();

        // Disable mesh updates during quick print
        const originalUpdateCounter = this.updateCounter;
        this.isQuickPrinting = true;
        this.useInterpolation = false; // Disable interpolation for quick print
        this.lastSegmentCount = 0; // Reset so final update will work

        // Process commands in batches to avoid freezing
        // During quickPrint, executeCommand only collects point data (no geometry creation),
        // so we can process many more commands per frame
        const batchSize = 10000;
        const totalCommands = this.commands.length;
        let processedCount = 0;

        const processBatch = () => {
            const endIndex = Math.min(processedCount + batchSize, totalCommands);

            // Process batch
            for (let i = processedCount; i < endIndex; i++) {
                const command = this.commands[i];
                this.executeCommand(command);
                this.currentCommandIndex = i + 1;
            }

            processedCount = endIndex;

            // Update progress periodically (but don't update mesh)
            if (this.onProgress && processedCount % 5000 === 0) {
                const currentCommand = this.commands[processedCount - 1];
                this.onProgress({
                    commandIndex: processedCount,
                    totalCommands: totalCommands,
                    layer: currentCommand?.layer || 0,
                    position: currentCommand?.position || { x: 0, y: 0, z: 0 },
                    extruding: false
                });
            }

            // Check if done
            if (processedCount >= totalCommands) {
                // Re-enable mesh updates
                this.isQuickPrinting = false;

                // Save final segment
                if (this.currentSegment.length > 1) {
                    const segmentCopy = this.takeSegment();
                    this.allPathSegments.push(segmentCopy);
                    this.currentSegment = [];
                }

                // Build all geometry in bulk from collected segments
                this._bulkBuildGeometry(() => {
                    this.parkHead(true);
                    this.followPrint();

                    // Enable click-to-remove interaction on the finished print
                    this.enablePrintInteraction();

                    // Update progress to 100%
                    if (this.onProgress) {
                        const lastCommand = this.commands[totalCommands - 1];
                        this.onProgress({
                            commandIndex: totalCommands,
                            totalCommands: totalCommands,
                            layer: lastCommand?.layer || 0,
                            position: lastCommand?.position || { x: 0, y: 0, z: 0 },
                            extruding: false
                        });
                    }

                    // Call completion callback
                    if (onComplete) {
                        onComplete();
                    }

                    // Call onComplete callback
                    if (this.onComplete) {
                        this.onComplete();
                    }
                });
            } else {
                // Schedule next batch
                requestAnimationFrame(processBatch);
            }
        };

        // Start processing
        processBatch();
    }

    /**
     * Start heat-up simulation
     */
    startHeatup(onComplete) {
        if (this.isHeating) return;

        this.isHeating = true;
        if (this.currentCommandIndex === 0) this.goToStart(PARK_RATE);
        else if (this.currentHotendTemp > this.targetHotendTemp - 10) {
            // A paused printer stays hot.
            this.isHeating = false;
            if (onComplete) onComplete();
            return;
        }
        const startTime = Date.now();

        // Simulate heat-up (takes about 2-3 seconds)
        // Real printers take 1-3 minutes, but we speed it up for UX
        const heatupDuration = 2500; // 2.5 seconds

        this.heatupInterval = setInterval(() => {
            const elapsed = Date.now() - startTime;
            const progress = Math.min(elapsed / heatupDuration, 1.0);

            // Ease-out curve for realistic heating
            const easeProgress = 1 - Math.pow(1 - progress, 3);

            // Update temperatures with some randomness for realism
            const hotendDelta = this.targetHotendTemp - 20;
            const bedDelta = this.targetBedTemp - 20;

            this.currentHotendTemp = Math.floor(20 + (hotendDelta * easeProgress) + (Math.random() * 3 - 1.5));
            this.currentBedTemp = Math.floor(20 + (bedDelta * easeProgress) + (Math.random() * 2 - 1));

            // Clamp to target
            if (this.currentHotendTemp > this.targetHotendTemp) this.currentHotendTemp = this.targetHotendTemp;
            if (this.currentBedTemp > this.targetBedTemp) this.currentBedTemp = this.targetBedTemp;

            // Update display (with null check for removed elements)
            const tempEl = document.getElementById('temp');
            if (tempEl) tempEl.textContent = this.currentHotendTemp;
            // Also update HUD if available
            const hudTempEl = document.getElementById('hud-temp');
            if (hudTempEl) hudTempEl.textContent = `${String(this.currentHotendTemp).padStart(3, ' ')}°C`;
            const hudBedTempEl = document.getElementById('hud-bed-temp');
            if (hudBedTempEl) hudBedTempEl.textContent = `${String(this.currentBedTemp).padStart(3, ' ')}°C`;

            // Check if heating complete
            if (progress >= 1.0) {
                clearInterval(this.heatupInterval);
                this.isHeating = false;
                this.currentHotendTemp = this.targetHotendTemp;
                this.currentBedTemp = this.targetBedTemp;
                if (tempEl) tempEl.textContent = this.currentHotendTemp;
                if (hudTempEl) hudTempEl.textContent = `${String(this.currentHotendTemp).padStart(3, ' ')}°C`;
                if (hudBedTempEl) hudBedTempEl.textContent = `${String(this.currentBedTemp).padStart(3, ' ')}°C`;

                if (onComplete) {
                    onComplete();
                }
            }
        }, 50); // Update every 50ms
    }

    /**
     * Reset temperature to room temperature
     */
    resetTemperature() {
        if (this.heatupInterval) {
            clearInterval(this.heatupInterval);
            this.heatupInterval = null;
        }
        this.isHeating = false;
        this.currentHotendTemp = 20;
        this.currentBedTemp = 20;
        // Update display (with null checks for removed elements)
        const tempEl = document.getElementById('temp');
        if (tempEl) tempEl.textContent = this.currentHotendTemp;
        const hudTempEl = document.getElementById('hud-temp');
        if (hudTempEl) hudTempEl.textContent = `${String(this.currentHotendTemp).padStart(3, ' ')}°C`;
        const hudBedTempEl = document.getElementById('hud-bed-temp');
        if (hudBedTempEl) hudBedTempEl.textContent = `${String(this.currentBedTemp).padStart(3, ' ')}°C`;
    }

    /**
     * Simulate realistic temperature fluctuation during printing
     * Real printers fluctuate ±2-3°C around the target due to PID controller behavior
     */
    fluctuateTemperatures() {
        const now = Date.now();
        // Only update every 2-4 seconds (randomized for natural feel)
        if (now - this.lastTempFluctuation < 2000) return;
        this.lastTempFluctuation = now + Math.random() * 2000; // Add 0-2s randomness

        // Hotend fluctuates ±2°C (more thermal mass = smaller fluctuation)
        const hotendFluctuation = (Math.random() - 0.5) * 4; // -2 to +2
        this.currentHotendTemp = Math.round(this.targetHotendTemp + hotendFluctuation);

        // Bed fluctuates ±1°C (larger thermal mass = even smaller fluctuation)
        const bedFluctuation = (Math.random() - 0.5) * 2; // -1 to +1
        this.currentBedTemp = Math.round(this.targetBedTemp + bedFluctuation);
    }

    /**
     * Export the printed model as STL file
     */
    exportAsSTL() {
        // Get loaded models from global scope
        if (typeof loadedModels === 'undefined' || loadedModels.length === 0) {
            alert('No models on build plate to export! Please load STL files first.');
            return;
        }

        // Collect all preview meshes from loaded models
        // Note: Don't check isEnabled() because meshes are hidden during print simulation
        const meshesToExport = [];
        for (const model of loadedModels) {
            if (model.previewMesh) {
                meshesToExport.push(model.previewMesh);
            }
        }

        if (meshesToExport.length === 0) {
            alert('No models to export! Model data may be missing.');
            return;
        }

        // Clone meshes before merging to preserve originals
        const clonedMeshes = meshesToExport.map((mesh, index) => {
            // Create a deep clone with geometry
            const clone = mesh.clone(`export_clone_${index}`, null, true, false);

            // Copy all transformations from original
            clone.position = mesh.position.clone();
            clone.rotation = mesh.rotation.clone();
            clone.scaling = mesh.scaling.clone();

            // Force world matrix computation
            clone.computeWorldMatrix(true);

            // Bake transformations into vertices so they're in world space
            clone.bakeCurrentTransformIntoVertices();

            return clone;
        });

        // Merge all cloned meshes into a single mesh for export
        const exportMesh = BABYLON.Mesh.MergeMeshes(
            clonedMeshes,
            true, // disposeSource - true to clean up clones
            true, // allow32BitsIndices - support large models
            undefined, // meshSubclass
            false, // subdivideWithSubMeshes
            false  // multiMultiMaterials
        );

        if (!exportMesh) {
            alert('Failed to merge meshes for export!');
            return;
        }

        // Generate STL file content
        const stlString = this.generateSTL(exportMesh);

        // Clean up the temporary merged mesh
        exportMesh.dispose();

        // Create blob and download
        const blob = new Blob([stlString], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'build_plate_models.stl';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);

        console.log(`STL file exported successfully! (${loadedModels.length} model${loadedModels.length > 1 ? 's' : ''} merged)`);
    }

    /**
     * Generate STL file content from a mesh
     */
    generateSTL(mesh) {
        const positions = mesh.getVerticesData(BABYLON.VertexBuffer.PositionKind);
        const indices = mesh.getIndices();

        if (!positions || !indices) {
            throw new Error('Mesh has no geometry data!');
        }

        let stl = 'solid print_model\n';

        // Process each triangle
        for (let i = 0; i < indices.length; i += 3) {
            const i1 = indices[i] * 3;
            const i2 = indices[i + 1] * 3;
            const i3 = indices[i + 2] * 3;

            // Get vertices
            const v1 = new BABYLON.Vector3(positions[i1], positions[i1 + 1], positions[i1 + 2]);
            const v2 = new BABYLON.Vector3(positions[i2], positions[i2 + 1], positions[i2 + 2]);
            const v3 = new BABYLON.Vector3(positions[i3], positions[i3 + 1], positions[i3 + 2]);

            // Calculate normal
            const edge1 = v2.subtract(v1);
            const edge2 = v3.subtract(v1);
            const normal = BABYLON.Vector3.Cross(edge1, edge2).normalize();

            // Write facet
            stl += `  facet normal ${normal.x.toExponential(6)} ${normal.y.toExponential(6)} ${normal.z.toExponential(6)}\n`;
            stl += `    outer loop\n`;
            stl += `      vertex ${v1.x.toExponential(6)} ${v1.y.toExponential(6)} ${v1.z.toExponential(6)}\n`;
            stl += `      vertex ${v2.x.toExponential(6)} ${v2.y.toExponential(6)} ${v2.z.toExponential(6)}\n`;
            stl += `      vertex ${v3.x.toExponential(6)} ${v3.y.toExponential(6)} ${v3.z.toExponential(6)}\n`;
            stl += `    endloop\n`;
            stl += `  endfacet\n`;
        }

        stl += 'endsolid print_model\n';
        return stl;
    }

    /**
     * Generate STL data string without downloading (for export to assets)
     * @returns {string|null} STL file content as string, or null if no models
     */
    generateSTLData() {
        // Get loaded models from global scope
        if (typeof loadedModels === 'undefined' || loadedModels.length === 0) {
            return null;
        }

        // Collect all preview meshes from loaded models
        const meshesToExport = [];
        for (const model of loadedModels) {
            if (model.previewMesh) {
                meshesToExport.push(model.previewMesh);
            }
        }

        if (meshesToExport.length === 0) {
            return null;
        }

        // Clone meshes before merging to preserve originals
        const clonedMeshes = meshesToExport.map((mesh, index) => {
            const clone = mesh.clone(`export_clone_${index}`, null, true, false);
            clone.position = mesh.position.clone();
            clone.rotation = mesh.rotation.clone();
            clone.scaling = mesh.scaling.clone();
            clone.computeWorldMatrix(true);
            clone.bakeCurrentTransformIntoVertices();
            return clone;
        });

        // Merge all cloned meshes into a single mesh for export
        const exportMesh = BABYLON.Mesh.MergeMeshes(
            clonedMeshes,
            true,
            true,
            undefined,
            false,
            false
        );

        if (!exportMesh) {
            return null;
        }

        // Generate STL file content
        const stlString = this.generateSTL(exportMesh);

        // Clean up the temporary merged mesh
        exportMesh.dispose();

        return stlString;
    }

    /**
     * Export the printed model as glTF file
     */
    async exportAsGLTF() {
        // Get loaded models from global scope
        if (typeof loadedModels === 'undefined' || loadedModels.length === 0) {
            alert('No models on build plate to export! Please load STL files first.');
            return;
        }

        // Check if GLTF2Export is available
        if (typeof BABYLON.GLTF2Export === 'undefined') {
            alert('glTF export is not available. Please make sure the Babylon.js serializers library is loaded.');
            return;
        }

        // Collect all preview meshes from loaded models
        // Note: Don't check isEnabled() because meshes are hidden during print simulation
        const meshesToExport = [];
        for (const model of loadedModels) {
            if (model.previewMesh) {
                meshesToExport.push(model.previewMesh);
            }
        }

        if (meshesToExport.length === 0) {
            alert('No models to export! Model data may be missing.');
            return;
        }

        // Create a material with the selected filament color for export
        const exportMaterial = new BABYLON.StandardMaterial("export_material", this.scene);
        exportMaterial.diffuseColor = this.filamentColor.clone();
        exportMaterial.specularColor = new BABYLON.Color3(0.2, 0.2, 0.2);
        exportMaterial.alpha = 1.0; // Fully opaque for export
        exportMaterial.backFaceCulling = false;

        // Temporarily replace materials with colored material for export
        const originalMaterials = [];
        for (const mesh of meshesToExport) {
            originalMaterials.push(mesh.material);
            mesh.material = exportMaterial;
        }

        try {
            // Export using Babylon's GLTF exporter
            // This preserves colors, materials, and creates a web-friendly format
            const result = await BABYLON.GLTF2Export.GLBAsync(this.scene, 'build_plate_models', {
                shouldExportNode: (node) => {
                    // Only export the loaded models' preview meshes
                    return meshesToExport.includes(node);
                }
            });

            // Download the file
            result.downloadFiles();

            console.log(`glTF file exported successfully! (${loadedModels.length} model${loadedModels.length > 1 ? 's' : ''} included with ${exportMaterial.diffuseColor.toHexString()} color)`);
        } catch (error) {
            console.error('glTF export error:', error);
            alert('Failed to export as glTF: ' + error.message);
        } finally {
            // Restore original materials
            for (let i = 0; i < meshesToExport.length; i++) {
                meshesToExport[i].material = originalMaterials[i];
            }
            // Clean up export material
            exportMaterial.dispose();
        }
    }

    /**
     * Build rectangular-bead geometry from allPathSegments.
     * Returns {positions, normals, indices} suitable for raw VertexData.
     *
     * Each path point gets a rectangular cross-section (4 verts: TL TR BR BL).
     * Adjacent rings are connected with 8 triangles. No end caps (realistic
     * crosshatch look for top/bottom layers, avoids filling holes in models).
     *
     * Coordinate system: Babylon Y-up. Beads are horizontal so the perpendicular
     * plane is XZ (horizontal spread) + Y (layer height).
     */
    _buildPrintedGeometry(layerHeight) {
        const segments = this.allPathSegments;
        if (!segments || segments.length === 0) return null;

        const halfW = this.lineThickness * 1.0;  // wider beads for solid walls
        const halfH = layerHeight * 0.6;          // taller for vertical overlap
        const TARGET_POINTS = 30000;

        // Classify segments: measure total points and identify shell vs interior
        // Shell = segments near extremes of Z (depth) or Y (height) axis
        let minZ = Infinity, maxZ = -Infinity;
        let minY = Infinity, maxY = -Infinity;
        let totalOrigPoints = 0;
        for (let s = 0; s < segments.length; s++) {
            const seg = segments[s];
            totalOrigPoints += seg.length;
            for (let i = 0; i < seg.length; i++) {
                const z = seg[i].z;
                const y = seg[i].y;
                if (z < minZ) minZ = z;
                if (z > maxZ) maxZ = z;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }

        const shellZone = 1.0; // mm
        const bottomZ = minZ + shellZone;
        const topZ = maxZ - shellZone;
        const bottomY = minY + shellZone;
        const topY = maxY - shellZone;

        function isShellSegment(seg) {
            const z = seg[0].z;
            const y = seg[0].y;
            return z <= bottomZ || z >= topZ || y <= bottomY || y >= topY;
        }

        // Classify each segment
        const classified = [];
        let shellShortPts = 0;
        let longPts = 0;
        let interiorShortPts = 0;

        for (let s = 0; s < segments.length; s++) {
            const seg = segments[s];
            if (seg.length < 2) continue;

            const isShell = isShellSegment(seg);
            const isLong = seg.length > 4;
            classified.push({ seg, isShell, isLong });

            if (isLong) {
                longPts += seg.length;
            } else if (isShell) {
                shellShortPts += seg.length;
            } else {
                interiorShortPts += seg.length;
            }
        }

        // Budget: shell capped at 50% of target, remainder split 60/40 long/interior
        const shellCap = Math.floor(TARGET_POINTS * 0.5);
        const shellSkip = shellShortPts > shellCap ? Math.max(1, Math.ceil(shellShortPts / shellCap)) : 1;
        const effectiveShellPts = shellSkip > 1 ? Math.floor(shellShortPts / shellSkip) : shellShortPts;
        const remaining = Math.max(TARGET_POINTS - effectiveShellPts, 4000);
        const longBudget = Math.floor(remaining * 0.6);
        const interiorBudget = remaining - longBudget;
        const longSkip = longPts > longBudget ? Math.max(2, Math.ceil(longPts / longBudget)) : 1;
        const interiorRate = interiorShortPts > 0 ? Math.min(1.0, interiorBudget / interiorShortPts) : 0;

        // Corner-preserving path simplification for long segments
        function simplifyPath(points) {
            if (points.length <= 2 || longSkip <= 1) return points;
            const result = [points[0]];
            const cornerThreshold = 0.5; // cross product magnitude ~30 degrees
            let lastAdded = 0;
            for (let i = 1; i < points.length - 1; i++) {
                const dx1 = points[i].x - points[i-1].x;
                const dz1 = points[i].z - points[i-1].z;
                const dx2 = points[i+1].x - points[i].x;
                const dz2 = points[i+1].z - points[i].z;
                const len1 = Math.sqrt(dx1*dx1 + dz1*dz1);
                const len2 = Math.sqrt(dx2*dx2 + dz2*dz2);
                if (len1 > 0.001 && len2 > 0.001) {
                    const cross = Math.abs(dx1*dz2 - dz1*dx2) / (len1 * len2);
                    if (cross > cornerThreshold) {
                        if (i !== lastAdded) {
                            result.push(points[i]);
                            lastAdded = i;
                        }
                        continue;
                    }
                }
                if (i - lastAdded >= longSkip) {
                    result.push(points[i]);
                    lastAdded = i;
                }
            }
            result.push(points[points.length - 1]);
            return result;
        }

        // Build geometry arrays
        const positions = [];
        const normals = [];
        const indices = [];
        const inv = 0.7071; // 1/sqrt(2) for 45-degree blended normals
        let vtxOffset = 0;
        let shellCounter = 0;

        for (let c = 0; c < classified.length; c++) {
            const { seg, isShell, isLong } = classified[c];

            // Determine which points to keep
            let points;
            if (isLong) {
                // Simplify with corner preservation
                points = simplifyPath(seg);
            } else if (isShell) {
                // Shell short: subsample if over cap
                if (shellSkip > 1) {
                    shellCounter++;
                    if (shellCounter % shellSkip !== 0) continue;
                }
                points = seg;
            } else {
                // Interior short: subsample
                if (Math.random() > interiorRate) continue;
                points = seg;
            }

            if (points.length < 2) continue;

            const segStart = vtxOffset;

            for (let i = 0; i < points.length; i++) {
                const pt = points[i];

                // Direction vector for this point
                let dir;
                if (i < points.length - 1) {
                    dir = points[i + 1].subtract(pt);
                } else {
                    dir = pt.subtract(points[i - 1]);
                }

                // Perpendicular in XZ plane (horizontal)
                const len = Math.sqrt(dir.x * dir.x + dir.z * dir.z);
                let perpX, perpZ;
                if (len > 0.0001) {
                    perpX = -dir.z / len;
                    perpZ = dir.x / len;
                } else {
                    perpX = 1;
                    perpZ = 0;
                }

                // 4 vertices per point: TL, TR, BR, BL
                // 45-degree blended normals so side faces catch light
                // TL: -perp * halfW, +halfH
                positions.push(pt.x + perpX * (-halfW), pt.y + halfH, pt.z + perpZ * (-halfW));
                normals.push(perpX * inv, inv, perpZ * inv);

                // TR: +perp * halfW, +halfH
                positions.push(pt.x + perpX * halfW, pt.y + halfH, pt.z + perpZ * halfW);
                normals.push(-perpX * inv, inv, -perpZ * inv);

                // BR: +perp * halfW, -halfH
                positions.push(pt.x + perpX * halfW, pt.y - halfH, pt.z + perpZ * halfW);
                normals.push(-perpX * inv, -inv, -perpZ * inv);

                // BL: -perp * halfW, -halfH
                positions.push(pt.x + perpX * (-halfW), pt.y - halfH, pt.z + perpZ * (-halfW));
                normals.push(perpX * inv, -inv, perpZ * inv);

                vtxOffset += 4;
            }

            // Connect rings: 8 triangles per pair
            for (let i = 0; i < points.length - 1; i++) {
                const base = segStart + i * 4;
                const next = base + 4;

                // Top face (TL, TR)
                indices.push(base + 0, next + 0, next + 1);
                indices.push(base + 0, next + 1, base + 1);

                // Right face (TR, BR)
                indices.push(base + 1, next + 1, next + 2);
                indices.push(base + 1, next + 2, base + 2);

                // Bottom face (BR, BL)
                indices.push(base + 2, next + 2, next + 3);
                indices.push(base + 2, next + 3, base + 3);

                // Left face (BL, TL)
                indices.push(base + 3, next + 3, next + 0);
                indices.push(base + 3, next + 0, base + 0);
            }

            // No end caps: crosshatch from infill lines is realistic
        }

        if (positions.length === 0) return null;

        return {
            positions: new Float32Array(positions),
            normals: new Float32Array(normals),
            indices: new Uint32Array(indices)
        };
    }

    /**
     * Export the 3D-printed model as GLB (download to computer).
     * Builds rectangular bead geometry from actual toolpath segments.
     */
    async exportPrintedGLB(layerHeight) {
        const geom = this._buildPrintedGeometry(layerHeight);
        if (!geom) {
            alert('No print data available for export.');
            return;
        }

        const mesh = new BABYLON.Mesh('printed_export', this.scene);
        const vertexData = new BABYLON.VertexData();
        vertexData.positions = geom.positions;
        vertexData.normals = geom.normals;
        vertexData.indices = geom.indices;
        vertexData.applyToMesh(mesh);

        const exportMaterial = new BABYLON.StandardMaterial('printed_export_mat', this.scene);
        const colorToUse = this.lockedPrintColor || this.filamentColor;
        exportMaterial.diffuseColor = colorToUse.clone();
        exportMaterial.specularColor = new BABYLON.Color3(0, 0, 0); // matte
        exportMaterial.emissiveColor = new BABYLON.Color3(
            colorToUse.r * 0.35, colorToUse.g * 0.35, colorToUse.b * 0.35
        );
        exportMaterial.alpha = 1.0;
        exportMaterial.backFaceCulling = false;
        mesh.material = exportMaterial;

        try {
            const result = await BABYLON.GLTF2Export.GLBAsync(this.scene, 'printed_model', {
                shouldExportNode: (node) => node === mesh
            });
            result.downloadFiles();
            console.log('Printed GLB exported successfully');
        } catch (error) {
            console.error('Printed GLB export error:', error);
            alert('Failed to export printed GLB: ' + error.message);
        } finally {
            mesh.dispose();
            exportMaterial.dispose();
        }
    }

    /**
     * Export the 3D-printed model as GLB and return the blob (for Save to Files).
     * Shares geometry building with exportPrintedGLB.
     */
    async exportPrintedGLBData(layerHeight) {
        const geom = this._buildPrintedGeometry(layerHeight);
        if (!geom) return null;

        const mesh = new BABYLON.Mesh('printed_export', this.scene);
        const vertexData = new BABYLON.VertexData();
        vertexData.positions = geom.positions;
        vertexData.normals = geom.normals;
        vertexData.indices = geom.indices;
        vertexData.applyToMesh(mesh);

        const exportMaterial = new BABYLON.StandardMaterial('printed_export_mat', this.scene);
        const colorToUse = this.lockedPrintColor || this.filamentColor;
        exportMaterial.diffuseColor = colorToUse.clone();
        exportMaterial.specularColor = new BABYLON.Color3(0, 0, 0);
        exportMaterial.emissiveColor = new BABYLON.Color3(
            colorToUse.r * 0.35, colorToUse.g * 0.35, colorToUse.b * 0.35
        );
        exportMaterial.alpha = 1.0;
        exportMaterial.backFaceCulling = false;
        mesh.material = exportMaterial;

        try {
            const result = await BABYLON.GLTF2Export.GLBAsync(this.scene, 'printed_model', {
                shouldExportNode: (node) => node === mesh
            });
            return result.glTFFiles['printed_model.glb'];
        } finally {
            mesh.dispose();
            exportMaterial.dispose();
        }
    }

    /**
     * Update scene lighting based on user controls
     * @param {Object} settings - { brightness: 0-1.5, shadowSoftness: 0-1, detailLevel: 0-1 }
     */
    updateLighting(settings) {
        if (!this.mainLight) return;

        this.lightingSettings = { ...this.lightingSettings, ...settings };

        const { brightness, shadowSoftness, detailLevel } = this.lightingSettings;

        // Brightness controls light intensity (0.3 - 1.5)
        this.mainLight.intensity = brightness;

        // Shadow softness controls ground color (higher = softer shadows)
        // 0 = dark ground color (harsh shadows), 1 = same as diffuse (no shadows)
        const groundValue = shadowSoftness;
        this.mainLight.groundColor = new BABYLON.Color3(groundValue, groundValue, groundValue);

        // Detail level controls emissive vs diffuse balance on materials
        // Higher detail = less emissive, more diffuse response = more visible layer lines
        // Lower detail = more emissive = flatter look
        const emissiveStrength = 1 - detailLevel; // Invert: high detail = low emissive

        // Update all frozen meshes and print material
        this.updateMaterialEmissive(emissiveStrength);
    }

    /**
     * Update emissive levels on all printed materials
     * @param {number} emissiveStrength - 0-1, how much emissive color to apply
     */
    updateMaterialEmissive(emissiveStrength) {
        // Update active tube material
        if (this.activeMaterial && this.activeMaterial.diffuseColor) {
            const baseColor = this.activeMaterial.diffuseColor;
            this.activeMaterial.emissiveColor = new BABYLON.Color3(
                baseColor.r * emissiveStrength,
                baseColor.g * emissiveStrength,
                baseColor.b * emissiveStrength
            );
        }

        for (const mat of [this.frozenMaterial, this.rainbowMaterial]) {
            if (!mat) continue;
            mat.unfreeze();
            mat.emissiveColor = mat.diffuseColor.scale(emissiveStrength);
            mat.freeze();
        }

        // Update print material (legacy, used by finalQualityRender)
        if (this.printMaterial && this.printMaterial.diffuseColor) {
            const baseColor = this.printMaterial.diffuseColor;
            this.printMaterial.emissiveColor = new BABYLON.Color3(
                baseColor.r * emissiveStrength,
                baseColor.g * emissiveStrength,
                baseColor.b * emissiveStrength
            );
        }

        // Update loaded model preview meshes (if any are using StandardMaterial)
        if (typeof loadedModels !== 'undefined') {
            for (const model of loadedModels) {
                if (model.previewMesh && model.previewMesh.material && model.previewMesh.material.diffuseColor) {
                    const baseColor = model.previewMesh.material.diffuseColor;
                    model.previewMesh.material.emissiveColor = new BABYLON.Color3(
                        baseColor.r * emissiveStrength,
                        baseColor.g * emissiveStrength,
                        baseColor.b * emissiveStrength
                    );
                }
            }
        }
    }

    /**
     * Enable click interaction on finished print for removal
     */
    enablePrintInteraction() {
        this.printInteractionEnabled = true;

        // Make all frozen meshes pickable
        this.frozenMeshes.forEach(mesh => {
            if (mesh && !mesh.isDisposed()) {
                mesh.isPickable = true;
            }
        });

        // Also make merged meshes pickable
        this.mergedMeshes.forEach(mesh => {
            if (mesh && !mesh.isDisposed()) {
                mesh.isPickable = true;
            }
        });

        // Add pointer observable for hover + click
        if (!this._printPointerObserver) {
            this._printPointerObserver = this.scene.onPointerObservable.add((pointerInfo) => {
                if (!this.printInteractionEnabled) return;

                switch (pointerInfo.type) {
                    case BABYLON.PointerEventTypes.POINTERMOVE: {
                        const pickResult = this.scene.pick(this.scene.pointerX, this.scene.pointerY, (mesh) => {
                            return this._isPrintMesh(mesh);
                        });
                        if (pickResult.hit) {
                            this.canvas.style.cursor = 'pointer';
                            // Highlight effect - slight emissive boost
                            if (this._hoveredPrintMesh !== pickResult.pickedMesh) {
                                this._clearPrintHighlight();
                                this._hoveredPrintMesh = pickResult.pickedMesh;
                                this._applyPrintHighlight(pickResult.pickedMesh);
                            }
                        } else {
                            this.canvas.style.cursor = '';
                            this._clearPrintHighlight();
                            this._hoveredPrintMesh = null;
                        }
                        break;
                    }
                    case BABYLON.PointerEventTypes.POINTERTAP: {
                        const pickResult = this.scene.pick(this.scene.pointerX, this.scene.pointerY, (mesh) => {
                            return this._isPrintMesh(mesh);
                        });
                        if (pickResult.hit) {
                            this._showRemovePopup(pointerInfo.event.clientX, pointerInfo.event.clientY);
                        }
                        break;
                    }
                }
            });
        }
    }

    /**
     * Check if a mesh belongs to the printed model
     */
    _isPrintMesh(mesh) {
        if (!mesh || mesh.isDisposed()) return false;
        return this.frozenMeshes.includes(mesh) || this.mergedMeshes.includes(mesh);
    }

    /**
     * Apply hover highlight to a print mesh
     */
    _applyPrintHighlight(mesh) {
        if (!mesh || !mesh.material) return;
        this._savedEmissive = mesh.material.emissiveColor ? mesh.material.emissiveColor.clone() : null;
        // Brighten slightly on hover
        mesh.material.emissiveColor = new BABYLON.Color3(0.4, 0.4, 0.4);
    }

    /**
     * Clear hover highlight from print mesh
     */
    _clearPrintHighlight() {
        if (this._hoveredPrintMesh && !this._hoveredPrintMesh.isDisposed() && this._hoveredPrintMesh.material) {
            if (this._savedEmissive) {
                this._hoveredPrintMesh.material.emissiveColor = this._savedEmissive;
            }
            this._savedEmissive = null;
        }
    }

    /**
     * Show popup near click point with remove option
     */
    _showRemovePopup(clientX, clientY) {
        this._hideRemovePopup();

        const popup = document.createElement('div');
        popup.id = 'print-remove-popup';
        popup.style.cssText = `
            position: fixed;
            left: ${clientX + 10}px;
            top: ${clientY - 20}px;
            background: #1c1f26;
            border: 1px solid #343a45;
            border-radius: 8px;
            padding: 8px 4px;
            z-index: 10000;
            box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5);
            animation: popupFadeIn 0.15s ease-out;
        `;

        // Add animation keyframes if not already added
        if (!document.getElementById('print-popup-styles')) {
            const style = document.createElement('style');
            style.id = 'print-popup-styles';
            style.textContent = `
                @keyframes popupFadeIn {
                    from { opacity: 0; transform: scale(0.9); }
                    to { opacity: 1; transform: scale(1); }
                }
            `;
            document.head.appendChild(style);
        }

        const removeBtn = document.createElement('button');
        removeBtn.textContent = 'Remove from Bed';
        removeBtn.style.cssText = `
            display: block;
            width: 100%;
            padding: 8px 16px;
            background: rgba(239, 68, 68, 0.2);
            color: #f87171;
            border: 1px solid rgba(239, 68, 68, 0.3);
            border-radius: 6px;
            cursor: pointer;
            font-size: 13px;
            font-family: inherit;
            transition: all 0.15s;
        `;
        removeBtn.onmouseenter = () => {
            removeBtn.style.background = 'rgba(239, 68, 68, 0.4)';
            removeBtn.style.color = '#fca5a5';
        };
        removeBtn.onmouseleave = () => {
            removeBtn.style.background = 'rgba(239, 68, 68, 0.2)';
            removeBtn.style.color = '#f87171';
        };
        removeBtn.onclick = (e) => {
            e.stopPropagation();
            this._hideRemovePopup();
            this.removePrint();
        };

        popup.appendChild(removeBtn);
        document.body.appendChild(popup);

        // Ensure popup stays within viewport
        requestAnimationFrame(() => {
            const rect = popup.getBoundingClientRect();
            if (rect.right > window.innerWidth) {
                popup.style.left = (clientX - rect.width - 10) + 'px';
            }
            if (rect.bottom > window.innerHeight) {
                popup.style.top = (clientY - rect.height - 10) + 'px';
            }
        });

        // Close popup when clicking elsewhere
        this._popupClickHandler = (e) => {
            if (!popup.contains(e.target)) {
                this._hideRemovePopup();
            }
        };
        setTimeout(() => {
            document.addEventListener('click', this._popupClickHandler);
        }, 0);
    }

    /**
     * Hide the remove popup
     */
    _hideRemovePopup() {
        const existing = document.getElementById('print-remove-popup');
        if (existing) {
            existing.remove();
        }
        if (this._popupClickHandler) {
            document.removeEventListener('click', this._popupClickHandler);
            this._popupClickHandler = null;
        }
    }

    /**
     * Remove the printed model from the bed
     */
    removePrint() {
        this.stopLapse();
        this.disablePrintInteraction();
        this.settleFalling();
        this.strandTo = null;
        this.dropStrand();
        this.cutAt(null);
        this.met = new Set();
        this.bentTo = null;

        // Dispose all frozen meshes
        this.frozenMeshes.forEach(mesh => {
            if (mesh && !mesh.isDisposed()) {
                if (mesh.material && mesh.material !== this.frozenMaterial) {
                    mesh.material.dispose();
                }
                mesh.dispose();
            }
        });
        this.frozenMeshes = [];

        // Dispose shared frozen material
        if (this.frozenMaterial) {
            this.frozenMaterial.dispose();
            this.frozenMaterial = null;
        }

        this.dropSharedMaterials();

        // Dispose merged meshes
        this.mergedMeshes.forEach(mesh => {
            if (mesh && !mesh.isDisposed()) {
                if (mesh.material) {
                    mesh.material.dispose();
                }
                mesh.dispose();
            }
        });
        this.mergedMeshes = [];

        // Dispose any remaining printed geometry
        this.printedGeometry.forEach(mesh => {
            if (mesh && !mesh.isDisposed()) {
                if (mesh.material) mesh.material.dispose();
                mesh.dispose();
            }
        });
        this.printedGeometry = [];

        // Dispose active tube
        if (this.lineMesh) {
            this.lineMesh.dispose();
            this.lineMesh = null;
        }
        if (this.activeMaterial) {
            this.activeMaterial.dispose();
            this.activeMaterial = null;
        }

        // Clear segment data
        this.pathSegments = [];
        this.allPathSegments = [];
        this.currentSegment = [];
        this.totalPointCount = 0;
        this.lockedPrintColor = null;

        this.currentCommandIndex = 0;
        this.parkHead();
        this.followPrint();

        // Notify via callback if available
        if (this.onPrintRemoved) {
            this.onPrintRemoved();
        }
    }

    /**
     * Disable print interaction (cleanup)
     */
    disablePrintInteraction() {
        this.printInteractionEnabled = false;
        this.canvas.style.cursor = '';
        this._clearPrintHighlight();
        this._hoveredPrintMesh = null;
        this._hideRemovePopup();

        if (this._printPointerObserver) {
            this.scene.onPointerObservable.remove(this._printPointerObserver);
            this._printPointerObserver = null;
        }

        // Make meshes non-pickable again
        this.frozenMeshes.forEach(mesh => {
            if (mesh && !mesh.isDisposed()) {
                mesh.isPickable = false;
            }
        });
        this.mergedMeshes.forEach(mesh => {
            if (mesh && !mesh.isDisposed()) {
                mesh.isPickable = false;
            }
        });
    }
}
