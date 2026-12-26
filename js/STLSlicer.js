/**
 * STL File Parser and Slicer
 * Converts STL 3D models into G-code
 */
class STLSlicer {
    constructor() {
        this.mesh = null;
        this.layerHeight = 0.2;
        this.infillPattern = 'grid';
        this.infillDensity = 20;
        this.nozzleTemp = 200;
        this.bedTemp = 60;
        this.wallThickness = 0.8; // 2 perimeters
        this.topBottomLayers = 3; // Number of solid layers at top and bottom
        this.nozzleDiameter = 0.4; // Nozzle size in mm (default 0.4mm - standard size)
    }

    /**
     * Parse STL file (binary or ASCII format)
     */
    async parseSTL(file) {
        const buffer = await file.arrayBuffer();
        const view = new DataView(buffer);

        // Check if binary or ASCII
        const header = new TextDecoder().decode(new Uint8Array(buffer, 0, 80));
        if (header.toLowerCase().includes('solid')) {
            return this.parseASCIISTL(buffer);
        } else {
            return this.parseBinarySTL(buffer, view);
        }
    }

    /**
     * Parse ASCII STL from a text string (used when restoring uploaded
     * models from saved project data, where geometry was serialized via
     * generateSTLFromMesh in main.js).
     */
    parseSTLText(text) {
        const buffer = new TextEncoder().encode(text).buffer;
        return this.parseASCIISTL(buffer);
    }

    /**
     * Parse binary STL format
     */
    parseBinarySTL(buffer, view) {
        const triangles = [];

        // Skip 80-byte header
        const numTriangles = view.getUint32(80, true);

        for (let i = 0; i < numTriangles; i++) {
            const offset = 84 + i * 50;

            // Normal vector (skip for now)
            // const normal = {
            //     x: view.getFloat32(offset, true),
            //     y: view.getFloat32(offset + 4, true),
            //     z: view.getFloat32(offset + 8, true)
            // };

            // Three vertices
            const v1 = {
                x: view.getFloat32(offset + 12, true),
                y: view.getFloat32(offset + 16, true),
                z: view.getFloat32(offset + 20, true)
            };

            const v2 = {
                x: view.getFloat32(offset + 24, true),
                y: view.getFloat32(offset + 28, true),
                z: view.getFloat32(offset + 32, true)
            };

            const v3 = {
                x: view.getFloat32(offset + 36, true),
                y: view.getFloat32(offset + 40, true),
                z: view.getFloat32(offset + 44, true)
            };

            triangles.push({ v1, v2, v3 });
        }

        console.log(`Parsed ${triangles.length} triangles from STL`);
        this.mesh = triangles;
        return triangles;
    }

    /**
     * Parse ASCII STL format
     */
    parseASCIISTL(buffer) {
        const text = new TextDecoder().decode(buffer);
        const lines = text.split('\n');
        const triangles = [];
        let currentTriangle = null;
        let vertexCount = 0;

        for (const line of lines) {
            const trimmed = line.trim();

            if (trimmed.startsWith('facet')) {
                currentTriangle = { v1: null, v2: null, v3: null };
                vertexCount = 0;
            } else if (trimmed.startsWith('vertex')) {
                const parts = trimmed.split(/\s+/);
                const vertex = {
                    x: parseFloat(parts[1]),
                    y: parseFloat(parts[2]),
                    z: parseFloat(parts[3])
                };

                if (vertexCount === 0) currentTriangle.v1 = vertex;
                else if (vertexCount === 1) currentTriangle.v2 = vertex;
                else if (vertexCount === 2) currentTriangle.v3 = vertex;
                vertexCount++;
            } else if (trimmed.startsWith('endfacet')) {
                if (currentTriangle && currentTriangle.v1 && currentTriangle.v2 && currentTriangle.v3) {
                    triangles.push(currentTriangle);
                }
            }
        }

        console.log(`Parsed ${triangles.length} triangles from ASCII STL`);
        this.mesh = triangles;
        return triangles;
    }

    /**
     * Get bounding box of mesh
     */
    getBoundingBox() {
        if (!this.mesh || this.mesh.length === 0) return null;

        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

        for (const tri of this.mesh) {
            for (const v of [tri.v1, tri.v2, tri.v3]) {
                if (v.x < minX) minX = v.x;
                if (v.y < minY) minY = v.y;
                if (v.z < minZ) minZ = v.z;
                if (v.x > maxX) maxX = v.x;
                if (v.y > maxY) maxY = v.y;
                if (v.z > maxZ) maxZ = v.z;
            }
        }

        return {
            min: { x: minX, y: minY, z: minZ },
            max: { x: maxX, y: maxY, z: maxZ },
            size: { x: maxX - minX, y: maxY - minY, z: maxZ - minZ }
        };
    }

    /**
     * Slice mesh into layers
     */
    sliceMesh() {
        if (!this.mesh) return null;

        const bbox = this.getBoundingBox();
        const numLayers = Math.ceil(bbox.size.z / this.layerHeight);
        const layers = [];

        console.log(`Slicing into ${numLayers} layers...`);

        for (let layerNum = 0; layerNum < numLayers; layerNum++) {
            const z = bbox.min.z + (layerNum + 1) * this.layerHeight;
            const segments = this.sliceAtZ(z);

            if (segments.length > 0) {
                layers.push({
                    layerNum: layerNum,
                    z: z,
                    segments: segments
                });
            }
        }

        console.log(`Created ${layers.length} layers`);
        return layers;
    }

    /**
     * Slice mesh at specific Z height
     */
    sliceAtZ(z) {
        const segments = [];

        for (const tri of this.mesh) {
            const v1 = tri.v1;
            const v2 = tri.v2;
            const v3 = tri.v3;

            // Check if triangle intersects plane
            const intersections = [];

            // Check each edge
            const edges = [
                [v1, v2],
                [v2, v3],
                [v3, v1]
            ];

            for (const [va, vb] of edges) {
                // A point exactly on the plane counts as above it. With <= on both
                // sides it was counted by both edges that meet there, and CAD models
                // put points on round heights: the BlocksCAD turkey's body lost its
                // whole infill at z = 15 that way.
                if ((va.z < z) !== (vb.z < z)) {
                    if (Math.abs(va.z - vb.z) > 0.0001) { // Avoid division by zero
                        const t = (z - va.z) / (vb.z - va.z);
                        const intersection = {
                            x: va.x + t * (vb.x - va.x),
                            y: va.y + t * (vb.y - va.y)
                        };
                        intersections.push(intersection);
                    }
                }
            }

            // If we have exactly 2 intersections, we have a line segment
            if (intersections.length === 2 &&
                Math.hypot(intersections[0].x - intersections[1].x, intersections[0].y - intersections[1].y) > 1e-6) {
                segments.push({
                    start: intersections[0],
                    end: intersections[1]
                });
            }
        }

        return segments;
    }

    /**
     * Detect horizontal surfaces from mesh triangles
     * Returns arrays of Z heights where top surfaces and bottom surfaces exist
     */
    detectHorizontalSurfaces() {
        if (!this.mesh || this.mesh.length === 0) return { topSurfaces: [], bottomSurfaces: [] };

        const topSurfaces = [];    // Z heights with upward-facing surfaces
        const bottomSurfaces = []; // Z heights with downward-facing surfaces
        // Use layer height as tolerance - surfaces within one layer are the same surface
        const tolerance = this.layerHeight;

        console.log(`\n--- Detecting horizontal surfaces (tolerance: ${tolerance}mm) ---`);

        let topTriangleCount = 0;
        let bottomTriangleCount = 0;

        for (const tri of this.mesh) {
            // Calculate triangle normal
            const v1 = tri.v1;
            const v2 = tri.v2;
            const v3 = tri.v3;

            // Edge vectors
            const edge1 = { x: v2.x - v1.x, y: v2.y - v1.y, z: v2.z - v1.z };
            const edge2 = { x: v3.x - v1.x, y: v3.y - v1.y, z: v3.z - v1.z };

            // Cross product for normal
            const normal = {
                x: edge1.y * edge2.z - edge1.z * edge2.y,
                y: edge1.z * edge2.x - edge1.x * edge2.z,
                z: edge1.x * edge2.y - edge1.y * edge2.x
            };

            // Normalize
            const length = Math.sqrt(normal.x * normal.x + normal.y * normal.y + normal.z * normal.z);
            if (length === 0) continue;
            normal.x /= length;
            normal.y /= length;
            normal.z /= length;

            // Check if horizontal (normal pointing mostly up or down)
            // Use threshold of 0.5 (about 60 degrees from horizontal) to catch more surfaces
            if (Math.abs(normal.z) > 0.5) {
                // Get average Z of triangle (the surface height)
                const avgZ = (v1.z + v2.z + v3.z) / 3;

                if (normal.z > 0) {
                    topTriangleCount++;
                    // Upward-facing = top surface
                    // Check if we already have a similar Z height
                    let found = false;
                    for (const existing of topSurfaces) {
                        if (Math.abs(existing - avgZ) < tolerance) {
                            found = true;
                            break;
                        }
                    }
                    if (!found) {
                        topSurfaces.push(avgZ);
                        console.log(`  Found TOP surface at Z=${avgZ.toFixed(2)} (normal.z=${normal.z.toFixed(2)})`);
                    }
                } else {
                    bottomTriangleCount++;
                    // Downward-facing = bottom surface
                    let found = false;
                    for (const existing of bottomSurfaces) {
                        if (Math.abs(existing - avgZ) < tolerance) {
                            found = true;
                            break;
                        }
                    }
                    if (!found) {
                        bottomSurfaces.push(avgZ);
                        console.log(`  Found BOTTOM surface at Z=${avgZ.toFixed(2)} (normal.z=${normal.z.toFixed(2)})`);
                    }
                }
            }
        }

        // Sort by Z height
        topSurfaces.sort((a, b) => a - b);
        bottomSurfaces.sort((a, b) => a - b);

        console.log(`Detected ${topSurfaces.length} unique top surface heights (from ${topTriangleCount} triangles)`);
        console.log(`Detected ${bottomSurfaces.length} unique bottom surface heights (from ${bottomTriangleCount} triangles)`);

        return { topSurfaces, bottomSurfaces };
    }

    /**
     * Analyze layer sequences to determine top/bottom solid layers
     * Handles multiple models with different heights correctly
     * Now also detects internal horizontal surfaces from mesh normals
     * Returns array of {isBottom: boolean, isTop: boolean} for each layer
     */
    analyzeLayerSequences(layers) {
        const sequences = new Array(layers.length).fill(null).map(() => ({
            isBottom: false,
            isTop: false
        }));

        if (layers.length === 0) return sequences;

        console.log(`\n=== Analyzing ${layers.length} layers for top/bottom detection ===`);
        console.log(`Top/Bottom layers setting: ${this.topBottomLayers}`);

        // NEW: Detect horizontal surfaces from mesh geometry
        const { topSurfaces, bottomSurfaces } = this.detectHorizontalSurfaces();
        console.log(`Found top surfaces at Z: ${topSurfaces.map(z => z.toFixed(2)).join(', ')}`);
        console.log(`Found bottom surfaces at Z: ${bottomSurfaces.map(z => z.toFixed(2)).join(', ')}`);

        // Mark bottom layers (first N layers from the start)
        for (let i = 0; i < Math.min(this.topBottomLayers, layers.length); i++) {
            sequences[i].isBottom = true;
        }
        console.log(`Marked layers 0-${Math.min(this.topBottomLayers, layers.length) - 1} as BOTTOM layers`);

        // Find top layers by looking for where geometry stops or changes significantly
        // A layer is a "top" layer if:
        // 1. It's one of the last N layers overall (global top)
        // 2. OR the next layer(s) have significantly less geometry (local top)

        for (let i = 0; i < layers.length; i++) {
            // Global top layers (last N layers)
            if (i >= layers.length - this.topBottomLayers) {
                sequences[i].isTop = true;
                if (i === layers.length - this.topBottomLayers) {
                    console.log(`Marked layers ${i} to ${layers.length - 1} as GLOBAL TOP layers`);
                }
                continue;
            }

            // Local top detection: Check if geometry significantly decreases in next layers
            // This handles shorter models on the same build plate
            const currentSegments = layers[i].segments.length;

            // NEW: Calculate total path length as a better metric than segment count
            // This catches when small models disappear even if large models remain
            let currentPathLength = 0;
            for (const seg of layers[i].segments) {
                const dx = seg.end.x - seg.start.x;
                const dy = seg.end.y - seg.start.y;
                currentPathLength += Math.sqrt(dx * dx + dy * dy);
            }

            // Look ahead further to catch geometry decreases (up to topBottomLayers + 1)
            let geometryDecreases = false;
            const lookAheadLayers = Math.min(this.topBottomLayers + 1, layers.length - i - 1);

            // Debug: Log segment counts and path length for analysis
            if (i % 5 === 0) { // Log every 5th layer to avoid spam
                console.log(`  Layer ${i}: ${currentSegments} segments, ${currentPathLength.toFixed(1)} path length`);
            }

            for (let j = 1; j <= lookAheadLayers; j++) {
                const nextIndex = i + j;
                if (nextIndex < layers.length) {
                    const nextSegments = layers[nextIndex].segments.length;

                    // Calculate next layer's path length
                    let nextPathLength = 0;
                    for (const seg of layers[nextIndex].segments) {
                        const dx = seg.end.x - seg.start.x;
                        const dy = seg.end.y - seg.start.y;
                        nextPathLength += Math.sqrt(dx * dx + dy * dy);
                    }

                    // Calculate percentage decrease in BOTH metrics
                    const segmentDecrease = ((currentSegments - nextSegments) / currentSegments) * 100;
                    const pathDecrease = ((currentPathLength - nextPathLength) / currentPathLength) * 100;

                    // Use path length decrease as primary metric (more accurate for multi-model scenarios)
                    // Lowered to 10% to catch smaller models ending
                    if (pathDecrease > 10 && currentPathLength > 0) {
                        geometryDecreases = true;
                        console.log(`  Layer ${i}: Found ${pathDecrease.toFixed(0)}% path decrease (segments: ${segmentDecrease.toFixed(0)}%) at layer ${nextIndex}`);
                        break;
                    }

                    // ALSO detect when geometry completely disappears (model ends)
                    if (nextSegments === 0 && currentSegments > 0) {
                        geometryDecreases = true;
                        console.log(`  Layer ${i}: Found complete geometry end (${currentSegments} → 0 at layer ${nextIndex})`);
                        break;
                    }
                }
            }

            if (geometryDecreases) {
                // Mark this layer and the previous N-1 layers as top layers
                const startLayer = Math.max(0, i - this.topBottomLayers + 1);
                for (let k = startLayer; k <= i; k++) {
                    sequences[k].isTop = true;
                }
                console.log(`  ✓ Layer ${i}: Detected LOCAL TOP - Marking layers ${startLayer} to ${i} as top (${this.topBottomLayers} layers)`);
            }
        }

        // NEW: Mark layers near detected horizontal surfaces from mesh normals
        // This catches internal horizontal surfaces like the top of a cat's head between ears
        console.log(`\n--- Marking layers near horizontal surfaces ---`);

        const surfaceTolerance = this.topBottomLayers * this.layerHeight + this.layerHeight; // Extra tolerance

        for (const topZ of topSurfaces) {
            // Find layers at or just below this top surface
            // Check within topBottomLayers distance, plus a small buffer for rounding
            for (let i = 0; i < layers.length; i++) {
                const layerZ = layers[i].z;
                const distance = Math.abs(topZ - layerZ);
                // Mark if layer is close to the surface (within N layers below, or slightly above)
                if (distance < surfaceTolerance && layerZ <= topZ + this.layerHeight) {
                    if (!sequences[i].isTop) {
                        sequences[i].isTop = true;
                        console.log(`  ✓ Layer ${i} (Z=${layerZ.toFixed(2)}): Marked as TOP (surface at Z=${topZ.toFixed(2)}, dist=${distance.toFixed(2)})`);
                    }
                }
            }
        }

        for (const bottomZ of bottomSurfaces) {
            // Find layers at or just above this bottom surface
            for (let i = 0; i < layers.length; i++) {
                const layerZ = layers[i].z;
                const distance = Math.abs(layerZ - bottomZ);
                // Mark if layer is close to the surface (within N layers above, or slightly below)
                if (distance < surfaceTolerance && layerZ >= bottomZ - this.layerHeight) {
                    if (!sequences[i].isBottom) {
                        sequences[i].isBottom = true;
                        console.log(`  ✓ Layer ${i} (Z=${layerZ.toFixed(2)}): Marked as BOTTOM (surface at Z=${bottomZ.toFixed(2)}, dist=${distance.toFixed(2)})`);
                    }
                }
            }
        }

        // Summary
        const topLayers = sequences.filter(s => s.isTop).length;
        const bottomLayers = sequences.filter(s => s.isBottom).length;
        console.log(`\n=== Analysis Complete: ${bottomLayers} bottom layers, ${topLayers} top layers ===\n`);

        return sequences;
    }

    /**
     * Generate G-code from sliced layers with custom sequences (for multi-model support)
     */
    generateGCodeWithSequences(layers, infillPattern, infillDensity, sequences) {
        const allPaths = layers.map(layer => this.segmentsToPerimeter(layer.segments));
        this.tooBigForPattern = this.patternMoves(allPaths, infillPattern, infillDensity) > 400000;
        if (this.tooBigForPattern) infillPattern = 'grid';
        const gcode = [];

        // Header
        gcode.push('; Generated by 3D Printer Simulator - STL Slicer');
        gcode.push(`; Layer Height: ${this.layerHeight}mm`);
        gcode.push(`; Infill: ${infillPattern} at ${infillDensity}%`);
        gcode.push(`; Top/Bottom Solid Layers: ${this.topBottomLayers}`);
        gcode.push('; Multi-model per-model top/bottom detection enabled');
        gcode.push('');
        gcode.push('G28 ; Home all axes');
        gcode.push(`M104 S${this.nozzleTemp} ; Set hotend temperature`);
        gcode.push(`M140 S${this.bedTemp} ; Set bed temperature`);
        gcode.push(`G1 Z${this.layerHeight} F5000`);
        gcode.push('');

        let extrusionCounter = 0;
        this._supportLines = this.supportMode && this.supportMode !== 'none' ? this.computeSupports(layers, allPaths) : null;

        // Process each layer using provided sequences
        for (let i = 0; i < layers.length; i++) {
            const layer = layers[i];
            gcode.push(`; Layer ${layer.layerNum + 1} (Z=${layer.z.toFixed(3)})`);
            gcode.push(`G1 Z${layer.z.toFixed(3)} F5000`);

            const paths = allPaths[i];

            if (paths.length > 0) {
                if (i === 0) for (const line of this.brimLines(paths)) gcode.push(line.replace(/E0/, () => `E${extrusionCounter += 3}`));
                // Draw all perimeter paths
                for (let pathIdx = 0; pathIdx < paths.length; pathIdx++) {
                    const path = paths[pathIdx];

                    if (pathIdx > 0) {
                        gcode.push(`G0 X${path[0].x.toFixed(2)} Y${path[0].y.toFixed(2)} ; Travel to next shape`);
                    }

                    for (let i = 0; i < path.length; i++) {
                        const point = path[i];
                        if (i === 0 && pathIdx === 0) {
                            gcode.push(`G1 X${point.x.toFixed(2)} Y${point.y.toFixed(2)} E${extrusionCounter++}`);
                        } else if (i === 0) {
                            gcode.push(`G1 X${point.x.toFixed(2)} Y${point.y.toFixed(2)} E${extrusionCounter++}`);
                        } else {
                            gcode.push(`G1 X${point.x.toFixed(2)} Y${point.y.toFixed(2)} E${extrusionCounter += 3} F1500`);
                        }
                    }
                }

                // Generate infill
                const allPoints = paths.flat();
                const bbox = this.getLayerBoundingBox(allPoints);

                for (const line of this.layerInfillLines(i, allPaths, bbox, infillPattern, infillDensity)) {
                    gcode.push(line.replace(/E\d+/g, () => `E${extrusionCounter += 3}`));
                }
            }
        }

        // Footer
        gcode.push('');
        gcode.push('; Print complete');
        gcode.push('G1 Z' + (layers[layers.length - 1].z + 10) + ' F5000');
        gcode.push('M104 S0 ; Turn off hotend');
        gcode.push('M140 S0 ; Turn off bed');
        gcode.push('G28 X0 Y0 ; Home X and Y');
        gcode.push('M84 ; Disable motors');

        return gcode.join('\n');
    }

    /**
     * Generate G-code from sliced layers (original method - kept for compatibility)
     */
    generateGCode(layers, infillPattern, infillDensity) {
        const allPaths = layers.map(layer => this.segmentsToPerimeter(layer.segments));
        this.tooBigForPattern = this.patternMoves(allPaths, infillPattern, infillDensity) > 400000;
        if (this.tooBigForPattern) infillPattern = 'grid';
        const gcode = [];

        // Header
        gcode.push('; Generated by 3D Printer Simulator - STL Slicer');
        gcode.push(`; Layer Height: ${this.layerHeight}mm`);
        gcode.push(`; Infill: ${infillPattern} at ${infillDensity}%`);
        gcode.push(`; Top/Bottom Solid Layers: ${this.topBottomLayers}`);
        gcode.push('');
        gcode.push('G28 ; Home all axes');
        gcode.push(`M104 S${this.nozzleTemp} ; Set hotend temperature`);
        gcode.push(`M140 S${this.bedTemp} ; Set bed temperature`);
        gcode.push(`G1 Z${this.layerHeight} F5000`);
        gcode.push('');

        let extrusionCounter = 0;

        this._supportLines = this.supportMode && this.supportMode !== 'none' ? this.computeSupports(layers, allPaths) : null;

        // Process each layer
        for (let i = 0; i < layers.length; i++) {
            const layer = layers[i];
            gcode.push(`; Layer ${layer.layerNum + 1} (Z=${layer.z.toFixed(3)})`);
            gcode.push(`G1 Z${layer.z.toFixed(3)} F5000`);

            // Generate perimeters from segments (returns array of paths)
            const paths = allPaths[i];

            if (paths.length > 0) {
                if (i === 0) for (const line of this.brimLines(paths)) gcode.push(line.replace(/E0/, () => `E${extrusionCounter += 3}`));
                // Draw all perimeter paths (separate shapes like letters A, B, C)
                for (let pathIdx = 0; pathIdx < paths.length; pathIdx++) {
                    const path = paths[pathIdx];

                    if (pathIdx > 0) {
                        // Travel move to start of next path (non-extruding)
                        gcode.push(`G0 X${path[0].x.toFixed(2)} Y${path[0].y.toFixed(2)} ; Travel to next shape`);
                    }

                    // Draw this closed loop
                    for (let i = 0; i < path.length; i++) {
                        const point = path[i];
                        if (i === 0 && pathIdx === 0) {
                            // First point of first path
                            gcode.push(`G1 X${point.x.toFixed(2)} Y${point.y.toFixed(2)} E${extrusionCounter++}`);
                        } else if (i === 0) {
                            // First point of subsequent paths (already traveled to)
                            gcode.push(`G1 X${point.x.toFixed(2)} Y${point.y.toFixed(2)} E${extrusionCounter++}`);
                        } else {
                            // All other points
                            gcode.push(`G1 X${point.x.toFixed(2)} Y${point.y.toFixed(2)} E${extrusionCounter += 3} F1500`);
                        }
                    }
                }

                // Generate infill
                // Flatten all paths into single array for bbox calculation
                const allPoints = paths.flat();
                const bbox = this.getLayerBoundingBox(allPoints);

                for (const line of this.layerInfillLines(i, allPaths, bbox, infillPattern, infillDensity)) {
                    gcode.push(line.replace(/E\d+/g, () => `E${extrusionCounter += 3}`));
                }
            }

            gcode.push('');
        }

        // Footer
        gcode.push('; Finish');
        gcode.push('G1 Z' + (layers[layers.length - 1].z + 10) + ' F5000');
        gcode.push('M104 S0 ; Turn off hotend');
        gcode.push('M140 S0 ; Turn off bed');
        gcode.push('G28 X Y ; Home X and Y');
        gcode.push('M84 ; Disable steppers');

        return gcode.join('\n');
    }

    /**
     * Convert segments to perimeter paths (with proper path ordering)
     * Returns array of closed loops, each loop is an array of points
     */
    segmentsToPerimeter(segments) {
        if (segments.length === 0) return [];

        // Ends are matched exactly through a lookup. The old walk took the first
        // end within 0.01 mm, which near tiny facets (where the turkey's body
        // meets its base) was often the wrong one: the loop closed early and the
        // pieces it skipped were thrown away, leaving holes in the outline.
        // A clean mesh slice puts every point on exactly two pieces.
        const key = (p) => Math.round(p.x * 1e5) + ',' + Math.round(p.y * 1e5);
        const at = new Map();
        segments.forEach((seg, idx) => {
            for (const end of [seg.start, seg.end]) {
                const k = key(end);
                if (!at.has(k)) at.set(k, []);
                at.get(k).push(idx);
            }
        });
        const used = new Uint8Array(segments.length);
        // For a mesh with small cracks: the nearest free end, if it is close.
        const nearestFree = (p) => {
            let best = -1, bestD = 0.05;
            segments.forEach((seg, idx) => {
                if (used[idx]) return;
                for (const end of [seg.start, seg.end]) {
                    const d = Math.hypot(end.x - p.x, end.y - p.y);
                    if (d < bestD) { bestD = d; best = idx; }
                }
            });
            return best;
        };

        const paths = [];
        for (let first = 0; first < segments.length; first++) {
            if (used[first]) continue;
            used[first] = 1;
            const path = [{ x: segments[first].start.x, y: segments[first].start.y }];
            let last = segments[first].end;
            path.push({ x: last.x, y: last.y });
            const startKey = key(segments[first].start);
            while (key(last) !== startKey) {
                let next = (at.get(key(last)) || []).find(idx => !used[idx]);
                if (next === undefined) next = nearestFree(last);
                if (next === undefined || next < 0) break;
                used[next] = 1;
                const seg = segments[next];
                const near = Math.hypot(seg.start.x - last.x, seg.start.y - last.y) <= Math.hypot(seg.end.x - last.x, seg.end.y - last.y);
                last = near ? seg.end : seg.start;
                path.push({ x: last.x, y: last.y });
            }
            if (path.length >= 3) paths.push(path);
        }

        return paths;
    }

    /**
     * Get bounding box of layer
     */
    getLayerBoundingBox(perimeter) {
        if (perimeter.length === 0) return null;

        let minX = Infinity, minY = Infinity;
        let maxX = -Infinity, maxY = -Infinity;

        for (const point of perimeter) {
            if (point.x < minX) minX = point.x;
            if (point.y < minY) minY = point.y;
            if (point.x > maxX) maxX = point.x;
            if (point.y > maxY) maxY = point.y;
        }

        return { minX, minY, maxX, maxY };
    }

    // Infill for layer i: the sparse pattern everywhere, then solid lines only
    // where this layer becomes a surface, a spot with no plastic in one of the
    // topBottomLayers layers above (a top) or below (a bottom). It used to be
    // whole layers: any layer whose outline shrank 10% was a "top", so the
    // upper half of anything round printed solid. A real slicer works per spot,
    // so a dome gets a thin skin and keeps its infill inside.
    layerInfillLines(i, allPaths, bbox, infillPattern, infillDensity) {
        const sparse = [], out = [];
        const paths = allPaths[i];
        const support = this._supportLines && this._supportLines[i];
        // Over a gap the first lines go across it, from edge to edge, and the rest lie on those.
        const { air, across } = this.bridgeWay(paths, i ? allPaths[i - 1] : null, bbox);
        const held = i > 1 && this._supportLines && (this._supportLines[i - 2] || []).length;
        if (infillDensity > 0) {
            const out = sparse;
            out.push(`; Sparse infill (${infillDensity}%)`);
            const drawn = this.patternPaths(paths, infillPattern, infillDensity);
            if (drawn) {
                for (const path of drawn) {
                    path.forEach((p, k) => out.push(`${k ? 'G1' : 'G0'} X${p.x.toFixed(3)} Y${p.y.toFixed(3)}${k ? ' E0 F1500' : ''}`));
                }
            }
            const passes = drawn ? [] : infillPattern === 'grid' ? [0, 90] : [0];
            for (const angle of passes) out.push(...this.generateLayerInfill(bbox, infillPattern, infillDensity, paths, angle, passes.length));
        }
        const n = this.topBottomLayers;
        const neighbours = [];
        for (let k = 1; k <= n; k++) {
            neighbours.push(i + k < allPaths.length ? allPaths[i + k] : null);
            neighbours.push(i - k >= 0 ? allPaths[i - k] : null);
        }
        const spacing = this.nozzleDiameter * 0.875;
        const minPiece = this.nozzleDiameter * 1.5;
        // Lines stop half a line width inside the wall, as a real slicer's do.
        // Run to the wall's centre line they poked out past it wherever nothing
        // was above or below, and showed as dashes along the turkey's feathers.
        const wallGap = this.nozzleDiameter / 2;
        const inset = 0.2;
        let first = true;
        for (const vertical of across && !held ? [true, false] : [false, true]) {
            const lo = (vertical ? bbox.minX : bbox.minY) + inset;
            const hi = (vertical ? bbox.maxX : bbox.maxY) - inset;
            const pieces = [];
            for (let c = lo, row = 0; c <= hi + 0.01; c += spacing, row++) {
                const own = this.insideIntervals(paths, c, vertical);
                if (!own.length) continue;
                let exposed = own;
                let covered = own;
                for (const nb of neighbours) {
                    covered = nb ? this.intersectIntervals(covered, this.insideIntervals(nb, c, vertical)) : [];
                    if (!covered.length) break;
                }
                exposed = this.intersectIntervals(this.subtractIntervals(exposed, covered), this.insetIntervals(own, wallGap));
                for (const [a, b] of exposed) if (b - a >= minPiece) pieces.push({ row, c, a, b });
            }
            if (pieces.length && first) { out.push('; Solid surface'); first = false; }
            this.sweepOrder(pieces).forEach(({ c, a, b }, k) => {
                const [s0, e0] = k % 2 === 0 ? [a, b] : [b, a];
                const at = v => vertical ? `X${c.toFixed(3)} Y${v.toFixed(3)}` : `X${v.toFixed(3)} Y${c.toFixed(3)}`;
                out.push(`G0 ${at(s0)}`);
                out.push(`G1 ${at(e0)} E0 F1500`);
            });
        }
        if (air) out.push(...sparse);
        else out.unshift(...sparse);
        if (support && support.length) {
            out.push('; Support');
            support.forEach(([xa, ya, xb, yb], k) => {
                const [p, q, r, s] = k % 2 === 0 ? [xa, ya, xb, yb] : [xb, yb, xa, ya];
                out.push(`G0 X${p.toFixed(3)} Y${q.toFixed(3)}`);
                out.push(`G1 X${r.toFixed(3)} Y${s.toFixed(3)} E0 F1500`);
            });
        }
        return out;
    }

    // Does this layer reach over nothing, and is the gap held at both ends front to back rather
    // than side to side? (The mat on top of supports runs front to back, so over those it is always side to side.)
    bridgeWay(paths, below, bbox) {
        const held = [0, 0];
        let air = 0;
        if (below) [false, true].forEach((vertical, w) => {
            const hi = vertical ? bbox.maxX : bbox.maxY;
            for (let c = (vertical ? bbox.minX : bbox.minY) + 0.5; c < hi; c += 1) {
                const own = this.insideIntervals(paths, c, vertical);
                for (const [a, b] of this.subtractIntervals(own, this.insideIntervals(below, c, vertical))) {
                    if (b - a < 1) continue;
                    air += b - a;
                    if (own.some(([p, q]) => a - p > 0.3 && q - b > 0.3)) held[w] += b - a;
                }
            }
        });
        return { air: air > 0, across: held[1] > held[0] };
    }

    // Finish one patch before starting the next. Taken row by row, the two thin strips under a
    // wide roof sent the nozzle across the whole part on every line, and most of the time went there.
    sweepOrder(pieces) {
        const rows = new Map();
        for (const p of pieces) {
            if (!rows.has(p.row)) rows.set(p.row, []);
            rows.get(p.row).push(p);
        }
        const done = new Set(), order = [];
        for (const start of pieces) {
            let p = start;
            while (p && !done.has(p)) {
                done.add(p);
                order.push(p);
                const { a, b } = p;
                p = (rows.get(p.row + 1) || []).find(q => !done.has(q) && q.a < b && q.b > a);
            }
        }
        return order;
    }

    // Honeycomb and concentric infill as polylines, or null for the patterns made of
    // straight lines. A straight-sided part has the same outline for hundreds of
    // layers, so the last answer is kept.
    patternPaths(paths, pattern, density) {
        if (pattern !== 'honeycomb' && pattern !== 'concentric') return null;
        paths = paths.map(path => this.withoutStraightPoints(path));
        const key = [pattern, density, ...paths.map(path => path.map(p => p.x.toFixed(3) + ' ' + p.y.toFixed(3)).join())].join('|');
        if (this._patternKey !== key) {
            this._patternKey = key;
            this._patternPaths = pattern === 'honeycomb' ? this.honeycombPaths(paths, density) : this.concentricPaths(paths, density);
        }
        return this._patternPaths;
    }

    // A flat wall is two triangles, and the cut through the edge between them leaves a
    // point partway along that moves on every layer.
    withoutStraightPoints(path) {
        const closed = path.length > 1 && Math.abs(path[0].x - path[path.length - 1].x) < 1e-4 && Math.abs(path[0].y - path[path.length - 1].y) < 1e-4;
        const out = [];
        for (const p of closed ? path.slice(0, -1) : path) {
            while (out.length > 1 && this.isStraight(out[out.length - 2], out[out.length - 1], p)) out.pop();
            out.push(p);
        }
        while (out.length > 3 && this.isStraight(out[out.length - 2], out[out.length - 1], out[0])) out.pop();
        while (out.length > 3 && this.isStraight(out[out.length - 1], out[0], out[1])) out.shift();
        return out;
    }

    isStraight(a, b, c) {
        const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
        const len = Math.sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy));
        return len < 1e-10 || (Math.abs(ux * vy - uy * vx) < 1e-4 * len && ux * vx + uy * vy > 0);
    }

    // Rows of half hexagons, each the mirror of the one before, so they close into
    // cells. Laid out from the middle of the plate and not from the layer's edge:
    // cells have to sit on the cells below them.
    honeycombPaths(paths, density) {
        // Line length per area is 8 / (3 * sqrt(3) * side), which gives the side for a density.
        const side = this.nozzleDiameter * 8 / (3 * Math.sqrt(3)) / (density / 100);
        const h = side * Math.sqrt(3) / 2, period = 3 * side, gap = this.nozzleDiameter / 2;
        const { minX, minY, maxX, maxY } = this.getLayerBoundingBox(paths.flat());
        const edges = [];
        for (const path of paths) path.forEach((a, i) => {
            const b = path[(i + 1) % path.length];
            if (a.x !== b.x || a.y !== b.y) edges.push([a, b]);
        });
        const out = [];
        for (let row = Math.floor(minY / h); row * h < maxY; row++) {
            const y0 = row * h, y1 = y0 + h;
            const near = edges.filter(([a, b]) => Math.min(a.y, b.y) <= y1 && Math.max(a.y, b.y) >= y0);
            if (!near.length) continue;
            const [from, to] = row % 2 === 0 ? [y0, y1] : [y1, y0];
            const line = [];
            for (let base = Math.floor(minX / period) * period; base < maxX + period; base += period) {
                line.push({ x: base, y: from }, { x: base + side, y: from }, { x: base + 1.5 * side, y: to }, { x: base + 2.5 * side, y: to });
            }
            const pieces = this.clipToLayer(line, near, gap);
            if (row % 2) pieces.reverse().forEach(piece => piece.reverse());
            out.push(...pieces);
        }
        return out;
    }

    // Roughly how many moves a pattern of short lines takes. A part as wide as the plate runs
    // past a million, more than a Chromebook tab can hold. Outlines only, holes not taken off.
    patternMoves(allPaths, pattern, density) {
        if (pattern !== 'honeycomb' && pattern !== 'concentric') return 0;
        const full = density / 100;
        // Honeycomb moves are one cell side long; a ring's average about 4 mm.
        const perSquare = pattern === 'honeycomb' ? 4 * full * full : full / this.nozzleDiameter / 4;
        let area = 0;
        for (const paths of allPaths) for (const path of paths) {
            let twice = 0;
            path.forEach((a, i) => { const b = path[(i + 1) % path.length]; twice += a.x * b.y - b.x * a.y; });
            area += Math.abs(twice) / 2;
        }
        return area * perSquare;
    }

    // The parts of a polyline inside the layer (even-odd), stopping gap short of the walls.
    clipToLayer(line, edges, gap) {
        const inside = (x, y) => {
            let odd = false;
            for (const [a, b] of edges) if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) odd = !odd;
            return odd;
        };
        const out = [];
        let run = null;
        const finish = () => {
            if (run && run.cut) this.trimEnd(run.pts, gap);
            if (run && run.pts.length > 1) out.push(run.pts);
            run = null;
        };
        for (let i = 1; i < line.length; i++) {
            const p = line[i - 1], q = line[i], dx = q.x - p.x, dy = q.y - p.y;
            const cuts = [0, 1];
            for (const [a, b] of edges) {
                const ex = b.x - a.x, ey = b.y - a.y, det = dx * ey - dy * ex;
                if (Math.abs(det) < 1e-12) continue;
                const t = ((a.x - p.x) * ey - (a.y - p.y) * ex) / det, u = ((a.x - p.x) * dy - (a.y - p.y) * dx) / det;
                if (t > 0 && t < 1 && u >= 0 && u <= 1) cuts.push(t);
            }
            cuts.sort((a, b) => a - b);
            for (let k = 1; k < cuts.length; k++) {
                const t0 = cuts[k - 1], t1 = cuts[k];
                if (t1 - t0 < 1e-9) continue;
                const a = { x: p.x + dx * t0, y: p.y + dy * t0 }, b = { x: p.x + dx * t1, y: p.y + dy * t1 };
                if (!inside((a.x + b.x) / 2, (a.y + b.y) / 2)) {
                    if (run) run.cut = true;
                    finish();
                    continue;
                }
                if (!run) {
                    run = { pts: [a], cut: false };
                    run.pts.push(b);
                    run.pts.reverse();
                    this.trimEnd(run.pts, gap);
                    run.pts.reverse();
                    if (run.pts.length < 2) run.pts = [b];
                } else {
                    run.pts.push(b);
                }
            }
        }
        finish();
        return out;
    }

    trimEnd(pts, gap) {
        while (pts.length > 1) {
            const q = pts[pts.length - 1], p = pts[pts.length - 2];
            const len = Math.hypot(q.x - p.x, q.y - p.y);
            if (len > gap + 1e-6) {
                const t = (len - gap) / len;
                pts[pts.length - 1] = { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
                return;
            }
            pts.pop();
            gap -= len;
        }
    }

    // Rings that follow the outline: contours of the distance to the nearest wall.
    // Shifting the outline inward point by point ties itself in knots at narrow
    // places and holes; a distance field has no such cases.
    concentricPaths(paths, density, brim = 0) {
        const spacing = brim ? this.nozzleDiameter : density >= 100 ? this.nozzleDiameter * 0.875 : this.nozzleDiameter / (density / 100);
        let { minX, minY, maxX, maxY } = this.getLayerBoundingBox(paths.flat());
        // A brim is the same rings on the other side of the wall
        minX -= brim; minY -= brim; maxX += brim; maxY += brim;
        const w = maxX - minX, d = maxY - minY;
        const g = Math.max(Math.min(spacing / 3, 0.5), Math.sqrt(w * d / (brim ? 60000 : 15000)));
        const nx = Math.ceil(w / g) + 3, ny = Math.ceil(d / g) + 3;
        const x0 = minX - g, y0 = minY - g;
        const edges = [];
        for (const path of paths) path.forEach((a, i) => {
            const b = path[(i + 1) % path.length];
            const ex = b.x - a.x, ey = b.y - a.y;
            if (ex || ey) edges.push(a.x, a.y, ex, ey, 1 / (ex * ex + ey * ey));
        });
        const wall = Float64Array.from(edges);
        const dist = new Float64Array(nx * ny).fill(Infinity); // squared until the sign goes on
        const nearest = new Int32Array(nx * ny).fill(-1);
        const offer = (i, j, e) => {
            const at = j * nx + i;
            if (e < 0 || nearest[at] === e) return;
            const px = x0 + i * g - wall[e], py = y0 + j * g - wall[e + 1], ex = wall[e + 2], ey = wall[e + 3];
            let t = (px * ex + py * ey) * wall[e + 4];
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const dx = px - t * ex, dy = py - t * ey, v = dx * dx + dy * dy;
            if (v < dist[at]) { dist[at] = v; nearest[at] = e; }
        };
        for (let e = 0; e < wall.length; e += 5) {
            const steps = Math.ceil(Math.sqrt(1 / wall[e + 4]) / (g / 2));
            for (let k = 0; k <= steps; k++) {
                const i = Math.floor((wall[e] + wall[e + 2] * k / steps - x0) / g), j = Math.floor((wall[e + 1] + wall[e + 3] * k / steps - y0) / g);
                offer(i, j, e); offer(i + 1, j, e); offer(i, j + 1, e); offer(i + 1, j + 1, e);
            }
        }
        // Each point then tries the walls its neighbours are nearest to, sweeping both ways twice.
        for (let pass = 0; pass < 4; pass++) {
            const step = pass % 2 ? -1 : 1;
            for (let jj = 0; jj < ny; jj++) for (let ii = 0; ii < nx; ii++) {
                const i = step > 0 ? ii : nx - 1 - ii, j = step > 0 ? jj : ny - 1 - jj, at = j * nx + i;
                if (i - step >= 0 && i - step < nx) offer(i, j, nearest[at - step]);
                if (j - step < 0 || j - step >= ny) continue;
                const row = at - step * nx;
                offer(i, j, nearest[row]);
                if (i > 0) offer(i, j, nearest[row - 1]);
                if (i + 1 < nx) offer(i, j, nearest[row + 1]);
            }
        }
        for (let j = 0; j < ny; j++) {
            const spans = this.insideIntervals(paths, y0 + j * g, false);
            for (let i = 0; i < nx; i++) {
                const x = x0 + i * g, at = j * nx + i;
                dist[at] = Math.sqrt(dist[at]) * (spans.some(span => x >= span[0] && x <= span[1]) !== brim > 0 ? 1 : -1);
            }
        }

        const rings = new Map();
        const cross = (m, n, level) => {
            // Lower index first, so both cells that share an edge get the same point.
            const [p, q] = m < n ? [m, n] : [n, m];
            const t = (level - dist[p]) / (dist[q] - dist[p]);
            const px = p % nx, py = (p - px) / nx, qx = q % nx, qy = (q - qx) / nx;
            return { x: x0 + (px + (qx - px) * t) * g, y: y0 + (py + (qy - py) * t) * g };
        };
        for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
            const at = j * nx + i;
            const lo = Math.min(dist[at], dist[at + 1], dist[at + nx], dist[at + nx + 1]);
            const hi = Math.max(dist[at], dist[at + 1], dist[at + nx], dist[at + nx + 1]);
            let k = Math.max(1, Math.floor(lo / spacing));
            if (k * spacing > hi) continue;
            const c = [at, at + 1, at + nx + 1, at + nx];
            const v = c.map(n => dist[n]);
            for (; k * spacing <= hi && (!brim || k * spacing <= brim); k++) {
                // A hair off the round number: a contour running exactly through grid points
                // meets itself there and the ends no longer pair up.
                const level = k * spacing + 0.0007;
                const on = v.map(x => x >= level);
                const ends = [];
                for (let e = 0; e < 4; e++) if (on[e] !== on[(e + 1) % 4]) ends.push(cross(c[e], c[(e + 1) % 4], level));
                if (!ends.length) continue;
                if (!rings.has(k)) rings.set(k, []);
                const list = rings.get(k);
                if (ends.length === 4 && ((v[0] + v[1] + v[2] + v[3]) / 4 >= level) === on[0]) {
                    list.push({ start: ends[0], end: ends[1] }, { start: ends[2], end: ends[3] });
                } else if (ends.length === 4) {
                    list.push({ start: ends[3], end: ends[0] }, { start: ends[1], end: ends[2] });
                } else {
                    list.push({ start: ends[0], end: ends[1] });
                }
            }
        }
        const out = [];
        for (const k of [...rings.keys()].sort((a, b) => a - b)) {
            for (const ring of this.segmentsToPerimeter(rings.get(k))) {
                let len = 0;
                for (let i = 1; i < ring.length; i++) len += Math.hypot(ring[i].x - ring[i - 1].x, ring[i].y - ring[i - 1].y);
                if (len > this.nozzleDiameter * 4) out.push(this.thinRing(ring, 0.03));
            }
        }
        return out;
    }

    // Flat rings around the foot of the part, printed first and peeled off after. Around the
    // outside only: in a hole they would be hard to cut out again.
    brimLines(paths) {
        if (!this.brimWidth) return [];
        const outer = paths.filter(p => !paths.some(q => q !== p && this.isPointInPolygon(p[0], q)));
        if (!outer.length) return [];
        const out = ['; Brim'];
        for (const ring of this.concentricPaths(outer, 100, this.brimWidth).reverse()) {
            ring.forEach((p, k) => out.push(`${k ? 'G1' : 'G0'} X${p.x.toFixed(3)} Y${p.y.toFixed(3)}${k ? ' E0 F1500' : ''}`));
        }
        out.push('; Walls');
        return out;
    }

    // Drops the points a closed ring does not need, keeping it within tol of where it was.
    thinRing(ring, tol) {
        const half = ring.length >> 1;
        const thin = (a, b) => {
            const p = ring[a], q = ring[b], dx = q.x - p.x, dy = q.y - p.y, len = Math.hypot(dx, dy) || 1;
            let far = 0, at = -1;
            for (let i = a + 1; i < b; i++) {
                const off = Math.abs((ring[i].x - p.x) * dy - (ring[i].y - p.y) * dx) / len;
                if (off > far) { far = off; at = i; }
            }
            return far > tol ? [...thin(a, at), ...thin(at, b)] : [p];
        };
        return [...thin(0, half), ...thin(half, ring.length - 1), ring[ring.length - 1]];
    }

    // Supports, the "lines" kind most slicers start with. The model is marked
    // on a 1 mm grid, layer by layer. A spot needs holding up when it starts
    // with nothing under it inside a 45 degree cone (no model within one cell
    // sideways in the layers 1 mm below). Under it a column of support runs
    // down to the plate ('plate': a column that meets the model is dropped) or
    // onto the model ('everywhere'), one empty layer short at the top and
    // bottom and a cell clear of the walls beside it, so it snaps off. Columns
    // print as lines every 2 mm. Returns, per layer, [x0, x1, y] lines.
    computeSupports(layers, allPaths) {
        const n = layers.length;
        if (n < 3) return null;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const paths of allPaths) for (const path of paths) for (const p of path) {
            if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
        }
        let g = 1;
        let cols = Math.ceil((x1 - x0) / g) + 1, rows = Math.ceil((y1 - y0) / g) + 1;
        // keep the grid under ~24M cells on very big prints
        while (cols * rows * n > 24e6) { g *= 1.5; cols = Math.ceil((x1 - x0) / g) + 1; rows = Math.ceil((y1 - y0) / g) + 1; }
        const cells = cols * rows;
        const occ = new Uint8Array(cells * n);
        for (let k = 0; k < n; k++) {
            for (let r = 0; r < rows; r++) {
                const y = y0 + (r + 0.5) * g;
                for (const [a, b] of this.insideIntervals(allPaths[k], y, false)) {
                    const c0 = Math.max(0, Math.ceil((a - x0) / g - 0.5)), c1 = Math.min(cols - 1, Math.floor((b - x0) / g - 0.5));
                    for (let c = c0; c <= c1; c++) occ[k * cells + r * cols + c] = 1;
                }
            }
        }
        const at = (k, r, c) => r >= 0 && r < rows && c >= 0 && c < cols && occ[k * cells + r * cols + c] === 1;
        const cone = Math.max(1, Math.round(g / this.layerHeight));
        const sup = new Uint8Array(cells * n);
        for (let k = 1; k < n; k++) {
            for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
                if (!at(k, r, c) || at(k - 1, r, c)) continue;
                // 45 degrees is one cell out for each cone of layers up, so only the layer that far
                // down may hold it from the side. Any nearer layer counted once, and steep
                // undersides like the bottom of a ball got no supports at all.
                const low = Math.max(0, k - cone);
                let held = false;
                for (let dr = -1; dr <= 1 && !held; dr++) for (let dc = -1; dc <= 1; dc++) if (at(low, r + dr, c + dc)) { held = true; break; }
                for (let m = low + 1; m < k && !held; m++) held = at(m, r, c);
                if (held) continue;
                let j = k - 2, column = [];
                for (; j >= 0 && !at(j, r, c); j--) column.push(j);
                if (j >= 0) {
                    if (this.supportMode === 'plate') continue;
                    column.pop(); // the empty layer on top of the model it stands on
                }
                for (const jj of column) sup[jj * cells + r * cols + c] = 1;
            }
        }
        const lines = [];
        const filled = (k, r, c) => r >= 0 && r < rows && c >= 0 && c < cols && sup[k * cells + r * cols + c] === 1;
        for (let k = 0; k < n; k++) {
            const out = [];
            // The last layer under the part is a closer mat laid across the rows, so nothing above
            // it has more than a millimeter to cross.
            const mat = (r, c) => k + 2 < n && filled(k, r, c) && at(k + 2, r, c) && !filled(k + 1, r, c);
            const run = (count, on, add) => {
                let start = -1;
                for (let v = 0; v <= count; v++) {
                    const yes = v < count && on(v);
                    if (yes && start < 0) start = v;
                    if (!yes && start >= 0) { add(start * g + 0.2, v * g - 0.2); start = -1; }
                }
            };
            for (let r = 0; r < rows; r++) {
                // Every other row, and always the one along the edge
                run(cols, c => filled(k, r, c) && !mat(r, c) && (r % 2 === 0 || !filled(k, r + 1, c) || !filled(k, r - 1, c)) &&
                    !at(k, r, c - 1) && !at(k, r, c + 1) && !at(k, r - 1, c) && !at(k, r + 1, c),
                (a, b) => out.push([x0 + a, y0 + (r + 0.5) * g, x0 + b, y0 + (r + 0.5) * g]));
            }
            for (let c = 0; c < cols; c++) {
                run(rows, r => mat(r, c), (a, b) => out.push([x0 + (c + 0.5) * g, y0 + a - 0.2, x0 + (c + 0.5) * g, y0 + b + 0.2]));
            }
            lines.push(out);
        }
        return lines;
    }

    // Where a scanline at c (y = c, or x = c when vertical) is inside the
    // layer's plastic, as sorted [from, to] pairs. Even-odd, so holes stay holes.
    insideIntervals(paths, c, vertical) {
        // Each layer is scanned hundreds of times, and again for every layer near it, so its
        // edges are laid out flat once: [across, along] at both ends.
        this._edges = this._edges || new WeakMap();
        let flat = this._edges.get(paths);
        if (!flat) {
            flat = [false, true].map(v => Float64Array.from(paths.flatMap(path => path.flatMap((a, i) => {
                const b = path[(i + 1) % path.length];
                return v ? [a.x, a.y, b.x, b.y] : [a.y, a.x, b.y, b.x];
            }))));
            this._edges.set(paths, flat);
        }
        const e = flat[vertical ? 1 : 0];
        const xs = [];
        for (let i = 0; i < e.length; i += 4) {
            const p = e[i], q = e[i + 2];
            // Half open, so a corner shared by two edges counts once. Even the tiniest edge counts:
            // skipping the one that closes a loop left an odd crossing, and a line shot across the gap.
            if ((p < c) !== (q < c)) xs.push(e[i + 1] + (c - p) / (q - p) * (e[i + 3] - e[i + 1]));
        }
        xs.sort((a, b) => a - b);
        const out = [];
        for (let k = 0; k + 1 < xs.length; k += 2) out.push([xs[k], xs[k + 1]]);
        return out;
    }

    insetIntervals(list, d) {
        return list.map(([lo, hi]) => [lo + d, hi - d]).filter(([lo, hi]) => hi > lo);
    }

    intersectIntervals(a, b) {
        const out = [];
        let i = 0, j = 0;
        while (i < a.length && j < b.length) {
            const lo = Math.max(a[i][0], b[j][0]), hi = Math.min(a[i][1], b[j][1]);
            if (hi > lo) out.push([lo, hi]);
            if (a[i][1] < b[j][1]) i++; else j++;
        }
        return out;
    }

    subtractIntervals(a, b) {
        const out = [];
        for (const [lo0, hi] of a) {
            let lo = lo0;
            for (const [blo, bhi] of b) {
                if (bhi <= lo || blo >= hi) continue;
                if (blo > lo) out.push([lo, blo]);
                lo = Math.max(lo, bhi);
            }
            if (hi > lo) out.push([lo, hi]);
        }
        return out;
    }

    /**
     * Check if a point is inside a polygon using ray casting algorithm
     */
    isPointInPolygon(point, polygon) {
        let inside = false;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const xi = polygon[i].x, yi = polygon[i].y;
            const xj = polygon[j].x, yj = polygon[j].y;

            const intersect = ((yi > point.y) !== (yj > point.y))
                && (point.x < (xj - xi) * (point.y - yi) / (yj - yi) + xi);
            if (intersect) inside = !inside;
        }
        return inside;
    }

    /**
     * Check if a point is inside any of the perimeter paths
     */
    isPointInsidePerimeters(point, paths) {
        for (const path of paths) {
            if (this.isPointInPolygon(point, path)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Check if a point is inside solid geometry (accounting for holes)
     * A point is in solid geometry if it's inside an odd number of polygons
     * (inside outer perimeter = 1, inside outer + inside hole = 2, etc.)
     * This correctly handles holes using the even-odd rule
     */
    isPointInSolidGeometry(point, paths) {
        let count = 0;
        for (const path of paths) {
            if (this.isPointInPolygon(point, path)) {
                count++;
            }
        }
        // Odd count = inside solid, Even count = inside hole
        return count % 2 === 1;
    }

    /**
     * Find horizontal line-polygon intersections for infill clipping
     */
    findLinePolygonIntersections(y, polygon) {
        const intersections = [];

        for (let i = 0; i < polygon.length; i++) {
            const p1 = polygon[i];
            const p2 = polygon[(i + 1) % polygon.length];

            // Check if the edge crosses the horizontal line at y
            // Use < and >= to avoid counting vertices twice (classic scanline problem)
            // This ensures each vertex is only counted once
            if ((p1.y < y && p2.y >= y) || (p1.y >= y && p2.y < y)) {
                const t = (y - p1.y) / (p2.y - p1.y);
                const x = p1.x + t * (p2.x - p1.x);
                intersections.push(x);
            }
        }

        return intersections;
    }

    /**
     * Find vertical line-polygon intersections for infill clipping
     */
    findVerticalLinePolygonIntersections(x, polygon) {
        const intersections = [];

        for (let i = 0; i < polygon.length; i++) {
            const p1 = polygon[i];
            const p2 = polygon[(i + 1) % polygon.length];

            // Check if the edge crosses the vertical line at x
            // Use < and >= to avoid counting vertices twice (classic scanline problem)
            // This ensures each vertex is only counted once
            if ((p1.x < x && p2.x >= x) || (p1.x >= x && p2.x < x)) {
                const t = (x - p1.x) / (p2.x - p1.x);
                const y = p1.y + t * (p2.y - p1.y);
                intersections.push(y);
            }
        }

        return intersections;
    }

    /**
     * Generate infill for a layer (clipped to perimeter paths)
     * @param {Object} bbox - Bounding box
     * @param {String} pattern - Infill pattern
     * @param {Number} density - Infill density percentage
     * @param {Array} paths - Perimeter paths
     * @param {Number} angle - Infill angle in degrees (0 = horizontal, 90 = vertical)
     */
    // directions: 2 when the caller lays a second pass at 90 degrees (grid), so each
    // pass is half as dense and the pair together reaches the requested density.
    generateLayerInfill(bbox, pattern, density, paths = null, angle = 0, directions = 1) {
        if (!bbox || density === 0) return [];

        const gcode = [];

        // For 100% density (solid layers), use tight spacing with overlap
        // For sparse infill, use density-based spacing with gaps
        // NOTE: Nozzle sizes typically 0.2-1.0mm (default 0.4mm)
        let spacing;
        if (density >= 100) {
            // Solid layers: lines overlap significantly for complete coverage
            // Calculate based on actual nozzle diameter (87.5% for good overlap)
            // This ensures no gaps regardless of nozzle size
            spacing = this.nozzleDiameter * 0.875;
        } else {
            // Density is the share of the area covered by plastic, the way real slicers
            // mean it: one line of nozzle width every (width / density), times the number
            // of directions. 20% grid on a 0.4 mm nozzle is a line every 4 mm each way.
            // The old linear 2-20 mm range put a 30 mm part at 2 lines for 20% and 3 for 60%.
            spacing = Math.max(this.nozzleDiameter * directions / (density / 100), this.nozzleDiameter);
        }

        // Inset the bounding box slightly (smaller inset for better coverage)
        const inset = 0.2;

        // Sparse lines sit at multiples of the spacing across the plate. Counted from
        // the layer's edge they slid sideways under a slope, so each hung over air.

        // Generate lines based on angle
        if (angle === 90) {
            // Vertical lines (90 degrees)
            const minX = bbox.minX + inset;
            const maxX = bbox.maxX - inset;
            const fillWidth = maxX - minX;
            const numLines = Math.ceil(fillWidth / spacing); // Use ceil to include last line

            const first = density >= 100 ? 0 : Math.ceil(minX / spacing);
            for (let i = first; i <= first + numLines; i++) {
                const x = density >= 100 ? minX + i * spacing : i * spacing;
                if (x > maxX + 0.01) break; // Small tolerance for floating point

                // Find all intersection points with all perimeter paths for this vertical line
                const allIntersections = [];

                if (paths) {
                    for (const path of paths) {
                        const intersections = this.findVerticalLinePolygonIntersections(x, path);
                        allIntersections.push(...intersections);
                    }
                }

                // Sort intersections from bottom to top
                allIntersections.sort((a, b) => a - b);

                // Pair intersections to create fill segments
                // Check each segment to ensure it's actually in solid geometry (not in holes)
                for (let j = 0; j < allIntersections.length; j += 2) {
                    if (j + 1 < allIntersections.length) {
                        // half a line width inside the wall at both ends, like the skin lines
                        const startY = allIntersections[j] + this.nozzleDiameter / 2;
                        const endY = allIntersections[j + 1] - this.nozzleDiameter / 2;

                        // Check midpoint of segment to ensure it's in solid geometry
                        const midY = (startY + endY) / 2;
                        const midpoint = { x: x, y: midY };

                        // Only generate line if segment is long enough AND midpoint is in solid geometry
                        if (endY - startY > 0.1 && this.isPointInSolidGeometry(midpoint, paths)) {
                            if (i % 2 === 0) {
                                gcode.push(`G0 X${x.toFixed(3)} Y${startY.toFixed(3)}`);
                                gcode.push(`G1 X${x.toFixed(3)} Y${endY.toFixed(3)} E0 F1500`);
                            } else {
                                gcode.push(`G0 X${x.toFixed(3)} Y${endY.toFixed(3)}`);
                                gcode.push(`G1 X${x.toFixed(3)} Y${startY.toFixed(3)} E0 F1500`);
                            }
                        }
                    }
                }
            }
        } else {
            // Horizontal lines (0 degrees)
            const minY = bbox.minY + inset;
            const maxY = bbox.maxY - inset;
            const fillHeight = maxY - minY;
            const numLines = Math.ceil(fillHeight / spacing); // Use ceil to include last line

            const first = density >= 100 ? 0 : Math.ceil(minY / spacing);
            for (let i = first; i <= first + numLines; i++) {
                const y = density >= 100 ? minY + i * spacing : i * spacing;
                if (y > maxY + 0.01) break; // Small tolerance for floating point

            // Find all intersection points with all perimeter paths
            const allIntersections = [];

            if (paths) {
                for (const path of paths) {
                    const intersections = this.findLinePolygonIntersections(y, path);
                    allIntersections.push(...intersections);
                }
            }

            // Sort intersections from left to right
            allIntersections.sort((a, b) => a - b);

            // Pair intersections to create fill segments
            // Check each segment to ensure it's actually in solid geometry (not in holes)
            for (let j = 0; j < allIntersections.length; j += 2) {
                if (j + 1 < allIntersections.length) {
                    const startX = allIntersections[j] + this.nozzleDiameter / 2;
                    const endX = allIntersections[j + 1] - this.nozzleDiameter / 2;

                    // Check midpoint of segment to ensure it's in solid geometry
                    const midX = (startX + endX) / 2;
                    const midpoint = { x: midX, y: y };

                    // Only generate line if segment is long enough AND midpoint is in solid geometry
                    if (endX - startX > 0.1 && this.isPointInSolidGeometry(midpoint, paths)) {
                        if (i % 2 === 0) {
                            gcode.push(`G0 X${startX.toFixed(3)} Y${y.toFixed(3)}`);
                            gcode.push(`G1 X${endX.toFixed(3)} Y${y.toFixed(3)} E0 F1500`);
                        } else {
                            gcode.push(`G0 X${endX.toFixed(3)} Y${y.toFixed(3)}`);
                            gcode.push(`G1 X${startX.toFixed(3)} Y${y.toFixed(3)} E0 F1500`);
                        }
                    }
                }
            }
            }
        }

        return gcode;
    }
}
