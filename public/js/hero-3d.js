import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

/**
 * Create a soft circular radial glow sprite texture on an offscreen canvas.
 * @param {string} innerColor - Core RGBA color.
 * @param {string} midColor - Midfalloff RGBA color.
 * @returns {THREE.CanvasTexture|null}
 */
function createGlowTexture(innerColor, midColor) {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const half = size / 2;
    const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0, innerColor);
    grad.addColorStop(0.28, midColor);
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
}

/**
 * Extract deduplicated vertex positions from a non-indexed or indexed BufferGeometry.
 * @param {THREE.BufferGeometry} geometry
 * @returns {THREE.Vector3[]}
 */
function getUniqueVertices(geometry) {
    const pos = geometry.attributes.position;
    const seen = new Set();
    const vertices = [];
    for (let i = 0; i < pos.count; i += 1) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        const key = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
        if (!seen.has(key)) {
            seen.add(key);
            vertices.push(new THREE.Vector3(x, y, z));
        }
    }
    return vertices;
}

/**
 * Mounts the interactive Three.js Hero Energy Core scene inside #hero3dStage.
 * Designed for clean unmounting and graceful fallback when WebGL is unavailable.
 * @param {HTMLElement} stageEl
 * @returns {{ destroy: () => void } | null}
 */
export function mountHero3D(stageEl) {
    if (!stageEl) return null;

    const canvasEl = stageEl.querySelector('#hero3dCanvas');
    const heroSection = stageEl.closest('.hero') || stageEl.parentElement;
    if (!canvasEl || !heroSection) return null;

    const markWebGLFallback = () => {
        stageEl.classList.remove('is-webgl-ready');
        stageEl.classList.add('is-webgl-fallback');
    };

    const showWebGLReady = () => {
        stageEl.classList.remove('is-webgl-fallback');
        stageEl.classList.add('is-webgl-ready');
    };

    // Guard missing WebGL support cleanly before initializing Three.js
    let renderer = null;
    try {
        const testCtx =
            canvasEl.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance' }) ||
            canvasEl.getContext('webgl', { antialias: true, alpha: false, powerPreference: 'high-performance' });
        if (!testCtx) {
            markWebGLFallback();
            return null;
        }

        renderer = new THREE.WebGLRenderer({
            canvas: canvasEl,
            context: testCtx,
            antialias: true,
            alpha: false,
            powerPreference: 'high-performance',
        });
    } catch {
        markWebGLFallback();
        return null;
    }

    const isMobileViewport = () => stageEl.clientWidth < 768 || window.innerWidth < 768;

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobileViewport() ? 1.5 : 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    const scene = new THREE.Scene();
    const bgHex = 0x000000;
    scene.background = new THREE.Color(bgHex);
    scene.fog = new THREE.FogExp2(bgHex, 0.018);

    const camera = new THREE.PerspectiveCamera(44, 1, 0.1, 100);
    camera.position.set(0, 0.15, 7.2);

    // Track disposable GPU resources cleanly
    const geometries = [];
    const materials = [];
    const textures = [];
    const trackGeo = (g) => {
        geometries.push(g);
        return g;
    };
    const trackMat = (m) => {
        materials.push(m);
        return m;
    };
    const trackTex = (t) => {
        if (t) textures.push(t);
        return t;
    };

    // Cyan, electric blue, indigo, and violet lighting setup
    const ambientLight = new THREE.AmbientLight(0x88a4d4, 0.55);
    const hemiLight = new THREE.HemisphereLight(0x38bdf8, 0x1e1b4b, 0.72);
    const cyanLight = new THREE.PointLight(0x22d3ee, 4.2, 26, 1.4);
    cyanLight.position.set(4.5, 3.2, 4.8);
    const electricBlueLight = new THREE.PointLight(0x2563eb, 3.6, 24, 1.4);
    electricBlueLight.position.set(-4.2, 2.2, -3.2);
    const violetLight = new THREE.PointLight(0xa855f7, 3.8, 24, 1.4);
    violetLight.position.set(-3.2, -3.4, 4.2);
    const indigoBackLight = new THREE.PointLight(0x4f46e5, 2.8, 22, 1.5);
    indigoBackLight.position.set(1.5, -2.5, -4.5);
    scene.add(ambientLight, hemiLight, cyanLight, electricBlueLight, violetLight, indigoBackLight);

    // Root transforms: positioning + floating + interactive parallax
    const coreRoot = new THREE.Group();
    const parallaxGroup = new THREE.Group();
    coreRoot.add(parallaxGroup);
    scene.add(coreRoot);

    // Soft additive core aura backdrop sprite
    const auraTex = trackTex(createGlowTexture('rgba(34, 211, 238, 0.65)', 'rgba(99, 102, 241, 0.18)'));
    let coreAura = null;
    if (auraTex) {
        coreAura = new THREE.Sprite(
            trackMat(
                new THREE.SpriteMaterial({
                    map: auraTex,
                    color: 0x38bdf8,
                    transparent: true,
                    opacity: 0.42,
                    blending: THREE.AdditiveBlending,
                    depthWrite: false,
                })
            )
        );
        coreAura.scale.set(5.4, 5.4, 1);
        parallaxGroup.add(coreAura);
    }

    // 1. Detailed Central Icosahedron / Geodesic Energy Structure
    const innerNucleusGeo = trackGeo(new THREE.IcosahedronGeometry(0.56, 2));
    const innerNucleusMat = trackMat(
        new THREE.MeshStandardMaterial({
            color: 0x0ea5e9,
            emissive: 0x22d3ee,
            emissiveIntensity: 1.55,
            roughness: 0.18,
            metalness: 0.25,
            flatShading: true,
        })
    );
    const innerNucleus = new THREE.Mesh(innerNucleusGeo, innerNucleusMat);
    parallaxGroup.add(innerNucleus);

    // Mid iridescent/glass-like geodesic crystal shell
    const crystalGeo = trackGeo(new THREE.IcosahedronGeometry(1.12, 1));
    const crystalMat = trackMat(
        new THREE.MeshPhysicalMaterial({
            color: 0x102048,
            emissive: 0x1d4ed8,
            emissiveIntensity: 0.32,
            roughness: 0.1,
            metalness: 0.62,
            clearcoat: 1.0,
            clearcoatRoughness: 0.08,
            iridescence: 0.9,
            iridescenceIOR: 1.35,
            transparent: true,
            opacity: 0.84,
            flatShading: true,
        })
    );
    const crystalShell = new THREE.Mesh(crystalGeo, crystalMat);
    parallaxGroup.add(crystalShell);

    const crystalEdgesGeo = trackGeo(new THREE.EdgesGeometry(crystalGeo));
    const crystalEdgesMat = trackMat(
        new THREE.LineBasicMaterial({
            color: 0x67e8f9,
            transparent: true,
            opacity: 0.68,
        })
    );
    crystalShell.add(new THREE.LineSegments(crystalEdgesGeo, crystalEdgesMat));

    // Inner counter-rotating prism lattice
    const innerLatticeGeo = trackGeo(new THREE.OctahedronGeometry(0.84, 1));
    const innerLatticeEdges = trackGeo(new THREE.EdgesGeometry(innerLatticeGeo));
    const innerLattice = new THREE.LineSegments(
        innerLatticeEdges,
        trackMat(
            new THREE.LineBasicMaterial({
                color: 0x818cf8,
                transparent: true,
                opacity: 0.45,
            })
        )
    );
    parallaxGroup.add(innerLattice);

    // 2. Multiple Rotating Orbital Rings
    const rings = [];
    const ringSpecs = [
        { radius: 1.98, tube: 0.017, color: 0x22d3ee, emissive: 0x06b6d4, opacity: 0.85, tiltX: Math.PI * 0.38, tiltY: 0.12, speedZ: 0.28 },
        { radius: 1.7, tube: 0.011, color: 0x3b82f6, emissive: 0x2563eb, opacity: 0.7, tiltX: -Math.PI * 0.28, tiltY: Math.PI * 0.32, speedZ: -0.36 },
        { radius: 2.38, tube: 0.014, color: 0xa855f7, emissive: 0x9333ea, opacity: 0.68, tiltX: Math.PI * 0.2, tiltY: -Math.PI * 0.3, speedZ: 0.19 },
        { radius: 2.7, tube: 0.008, color: 0x6366f1, emissive: 0x4f46e5, opacity: 0.44, tiltX: -Math.PI * 0.44, tiltY: -0.18, speedZ: -0.14 },
    ];

    for (const spec of ringSpecs) {
        const ringGeo = trackGeo(new THREE.TorusGeometry(spec.radius, spec.tube, 14, 112));
        const ringMat = trackMat(
            new THREE.MeshStandardMaterial({
                color: spec.color,
                emissive: spec.emissive,
                emissiveIntensity: 0.95,
                roughness: 0.2,
                metalness: 0.5,
                transparent: true,
                opacity: spec.opacity,
            })
        );
        const mesh = new THREE.Mesh(ringGeo, ringMat);
        mesh.rotation.x = spec.tiltX;
        mesh.rotation.y = spec.tiltY;
        mesh.userData = { speedZ: spec.speedZ };
        parallaxGroup.add(mesh);
        rings.push(mesh);
    }

    // Precision tick segments along the outer indigo orbital ring
    const tickCount = 36;
    const tickPositions = new Float32Array(tickCount * 6);
    for (let i = 0; i < tickCount; i += 1) {
        const theta = (i / tickCount) * Math.PI * 2;
        const rInner = 2.63;
        const rOuter = i % 3 === 0 ? 2.83 : 2.76;
        tickPositions[i * 6] = Math.cos(theta) * rInner;
        tickPositions[i * 6 + 1] = Math.sin(theta) * rInner;
        tickPositions[i * 6 + 2] = 0;
        tickPositions[i * 6 + 3] = Math.cos(theta) * rOuter;
        tickPositions[i * 6 + 4] = Math.sin(theta) * rOuter;
        tickPositions[i * 6 + 5] = 0;
    }
    const tickGeo = trackGeo(new THREE.BufferGeometry());
    tickGeo.setAttribute('position', new THREE.BufferAttribute(tickPositions, 3));
    const tickLines = new THREE.LineSegments(
        tickGeo,
        trackMat(new THREE.LineBasicMaterial({ color: 0x818cf8, transparent: true, opacity: 0.45 }))
    );
    rings[3].add(tickLines);

    // 3. Outer Geometric Wireframe Cage
    const innerCageGeo = trackGeo(new THREE.IcosahedronGeometry(1.56, 1));
    const innerCageEdges = trackGeo(new THREE.EdgesGeometry(innerCageGeo));
    const innerCage = new THREE.LineSegments(
        innerCageEdges,
        trackMat(
            new THREE.LineBasicMaterial({
                color: 0x38bdf8,
                transparent: true,
                opacity: 0.34,
            })
        )
    );
    parallaxGroup.add(innerCage);

    const outerCageGeo = trackGeo(new THREE.IcosahedronGeometry(2.78, 0));
    const outerCageEdges = trackGeo(new THREE.EdgesGeometry(outerCageGeo));
    const outerCage = new THREE.LineSegments(
        outerCageEdges,
        trackMat(
            new THREE.LineBasicMaterial({
                color: 0x6366f1,
                transparent: true,
                opacity: 0.16,
            })
        )
    );
    parallaxGroup.add(outerCage);

    // 4. Small Glowing Nodes Distributed Around Structure (Vertex anchors + Orbiting nodes)
    const cageVertices = getUniqueVertices(innerCageGeo);
    const vertexNodeGeo = trackGeo(new THREE.SphereGeometry(0.032, 10, 10));
    const cyanNodeMat = trackMat(
        new THREE.MeshBasicMaterial({ color: 0x67e8f9 })
    );
    const violetNodeMat = trackMat(
        new THREE.MeshBasicMaterial({ color: 0xc084fc })
    );

    cageVertices.forEach((v, idx) => {
        const nodeMesh = new THREE.Mesh(vertexNodeGeo, idx % 3 === 0 ? violetNodeMat : cyanNodeMat);
        nodeMesh.position.copy(v);
        innerCage.add(nodeMesh);
    });

    // Orbiting data nodes with subtle additive halo sprites
    const nodeSpriteTex = trackTex(createGlowTexture('rgba(255, 255, 255, 0.95)', 'rgba(56, 189, 248, 0.35)'));
    const orbitNodeGeo = trackGeo(new THREE.SphereGeometry(0.048, 12, 12));
    const electricNodeMat = trackMat(new THREE.MeshBasicMaterial({ color: 0x60a5fa }));
    const orbitingNodes = [];
    const orbitCount = 14;

    for (let i = 0; i < orbitCount; i += 1) {
        const mat = i % 3 === 1 ? violetNodeMat : i % 3 === 2 ? electricNodeMat : cyanNodeMat;
        const node = new THREE.Mesh(orbitNodeGeo, mat);
        if (nodeSpriteTex) {
            const halo = new THREE.Sprite(
                trackMat(
                    new THREE.SpriteMaterial({
                        map: nodeSpriteTex,
                        color: i % 3 === 1 ? 0xa855f7 : 0x22d3ee,
                        transparent: true,
                        opacity: 0.72,
                        blending: THREE.AdditiveBlending,
                        depthWrite: false,
                    })
                )
            );
            halo.scale.set(0.32, 0.32, 1);
            node.add(halo);
        }

        const planeTilt = (i % 4) * 0.48 - 0.72;
        node.userData = {
            angle: (i / orbitCount) * Math.PI * 2,
            radius: 1.72 + (i % 4) * 0.32,
            speed: (i % 2 === 0 ? 1 : -1) * (0.24 + (i % 5) * 0.055),
            tilt: planeTilt,
            bobAmp: 0.14 + (i % 3) * 0.08,
        };
        parallaxGroup.add(node);
        orbitingNodes.push(node);
    }

    // 5. Subtle Deep-Space Starfield
    const starCount = isMobileViewport() ? 380 : 760;
    const starPositions = new Float32Array(starCount * 3);
    const starColors = new Float32Array(starCount * 3);
    const palette = [
        new THREE.Color(0xe2e8f0),
        new THREE.Color(0x67e8f9),
        new THREE.Color(0x818cf8),
        new THREE.Color(0xc084fc),
    ];

    for (let i = 0; i < starCount; i += 1) {
        const r = 10 + Math.random() * 28;
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
        starPositions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
        starPositions[i * 3 + 2] = r * Math.cos(phi) - 4;

        const c = palette[i % palette.length];
        starColors[i * 3] = c.r;
        starColors[i * 3 + 1] = c.g;
        starColors[i * 3 + 2] = c.b;
    }

    const starGeo = trackGeo(new THREE.BufferGeometry());
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
    starGeo.setAttribute('color', new THREE.BufferAttribute(starColors, 3));

    const starTex = trackTex(createGlowTexture('rgba(255, 255, 255, 1)', 'rgba(148, 163, 184, 0.35)'));
    const starMat = trackMat(
        new THREE.PointsMaterial({
            size: 0.14,
            vertexColors: true,
            transparent: true,
            opacity: 0.72,
            map: starTex || null,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
        })
    );
    const starfield = new THREE.Points(starGeo, starMat);
    scene.add(starfield);

    // Subtle Bloom via EffectComposer on desktop/capable WebGL (falls back gracefully to direct render)
    let composer = null;
    let bloomPass = null;
    let renderTarget = null;
    let composerDisposables = [];

    const setupComposer = (width, height) => {
        if (isMobileViewport()) return;
        try {
            const rt = new THREE.WebGLRenderTarget(Math.max(1, width), Math.max(1, height), {
                type: THREE.HalfFloatType,
                samples: renderer.capabilities.isWebGL2 ? 4 : 0,
            });
            const ec = new EffectComposer(renderer, rt);
            const rPass = new RenderPass(scene, camera);
            const bPass = new UnrealBloomPass(new THREE.Vector2(Math.max(1, width), Math.max(1, height)), 0.5, 0.4, 0.65);
            const oPass = new OutputPass();
            ec.addPass(rPass);
            ec.addPass(bPass);
            ec.addPass(oPass);
            renderTarget = rt;
            composer = ec;
            bloomPass = bPass;
            composerDisposables = [rPass, bPass, oPass, ec];
        } catch {
            composer = null;
            bloomPass = null;
            renderTarget = null;
            composerDisposables = [];
        }
    };

    // Responsive framing keeps text legibility clear on left and balances mobile centering
    const layoutState = {
        baseX: 2.65,
        baseY: 0.22,
        baseScale: 1.0,
        baseCamZ: 7.1,
    };

    const handleResize = () => {
        const width = Math.max(1, stageEl.clientWidth);
        const height = Math.max(1, stageEl.clientHeight);
        const dpr = Math.min(window.devicePixelRatio || 1, width < 768 ? 1.5 : 2);
        renderer.setPixelRatio(dpr);
        renderer.setSize(width, height, false);

        camera.aspect = width / height;
        if (width >= 1200) {
            layoutState.baseX = 2.75;
            layoutState.baseY = 0.22;
            layoutState.baseScale = 1.02;
            layoutState.baseCamZ = 7.1;
        } else if (width >= 980) {
            layoutState.baseX = 2.4;
            layoutState.baseY = 0.22;
            layoutState.baseScale = 0.96;
            layoutState.baseCamZ = 7.15;
        } else if (width >= 768) {
            layoutState.baseX = 1.75;
            layoutState.baseY = 0.24;
            layoutState.baseScale = 0.88;
            layoutState.baseCamZ = 7.3;
        } else if (width >= 480) {
            layoutState.baseX = 0.0;
            layoutState.baseY = -0.1;
            layoutState.baseScale = 0.68;
            layoutState.baseCamZ = 7.9;
        } else {
            layoutState.baseX = 0.0;
            layoutState.baseY = -0.15;
            layoutState.baseScale = 0.56;
            layoutState.baseCamZ = 8.4;
        }
        coreRoot.scale.setScalar(layoutState.baseScale);
        camera.updateProjectionMatrix();

        if (composer) {
            composer.setPixelRatio(dpr);
            composer.setSize(width, height);
            if (bloomPass) {
                bloomPass.resolution.set(width, height);
            }
        }
    };

    setupComposer(stageEl.clientWidth, stageEl.clientHeight);
    handleResize();

    // Interactive state (pointer parallax, drag, scroll depth, reduced-motion, visibility)
    const state = {
        pointerTargetX: 0,
        pointerTargetY: 0,
        pointerX: 0,
        pointerY: 0,
        dragTargetX: 0,
        dragTargetY: 0,
        dragX: 0,
        dragY: 0,
        isDragging: false,
        lastClientX: 0,
        lastClientY: 0,
        scrollProgress: 0,
        smoothScroll: 0,
        elapsed: 0,
        lastTick: performance.now(),
        rafId: 0,
        inViewport: true,
        isDestroyed: false,
    };

    const motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    let prefersReducedMotion = Boolean(motionQuery && motionQuery.matches);

    const renderFrame = (elapsed) => {
        if (state.isDestroyed) return;

        // Apply pointer parallax, optional drag rotation & scroll depth cleanly
        coreRoot.position.set(
            layoutState.baseX + state.pointerX * 0.26,
            layoutState.baseY + (prefersReducedMotion ? 0 : Math.sin(elapsed * 0.85) * 0.11) - state.pointerY * 0.18 + state.smoothScroll * 0.35,
            -state.smoothScroll * 0.6
        );

        parallaxGroup.rotation.y = state.pointerX * 0.28 + state.dragY + state.smoothScroll * 0.45;
        parallaxGroup.rotation.x = state.pointerY * 0.16 + state.dragX;

        // Camera smooth scroll depth (does not intercept scroll events)
        camera.position.z = layoutState.baseCamZ + state.smoothScroll * 1.45;
        camera.position.x = state.pointerX * 0.18;
        camera.position.y = 0.15 - state.pointerY * 0.12;

        // Core & cage animations
        innerNucleus.rotation.y = -elapsed * 0.42;
        innerNucleus.rotation.x = elapsed * 0.24;
        innerNucleusMat.emissiveIntensity = prefersReducedMotion ? 1.5 : 1.38 + Math.sin(elapsed * 2.2) * 0.24;

        crystalShell.rotation.y = elapsed * 0.22;
        crystalShell.rotation.z = Math.sin(elapsed * 0.45) * 0.12;

        innerLattice.rotation.y = -elapsed * 0.32;
        innerLattice.rotation.x = -elapsed * 0.18;

        innerCage.rotation.y = elapsed * 0.16;
        innerCage.rotation.x = elapsed * 0.09;

        outerCage.rotation.y = -elapsed * 0.08;
        outerCage.rotation.z = elapsed * 0.05;

        for (let i = 0; i < rings.length; i += 1) {
            const ring = rings[i];
            ring.rotation.z = elapsed * ring.userData.speedZ;
        }

        for (let i = 0; i < orbitingNodes.length; i += 1) {
            const n = orbitingNodes[i];
            const a = n.userData.angle + elapsed * n.userData.speed;
            const x = Math.cos(a) * n.userData.radius;
            const z = Math.sin(a) * n.userData.radius;
            const yTilt = z * Math.sin(n.userData.tilt);
            const zRot = z * Math.cos(n.userData.tilt);
            n.position.set(x, yTilt + Math.sin(a * 1.6) * n.userData.bobAmp, zRot);
        }

        starfield.rotation.y = elapsed * 0.014;
        starfield.rotation.x = state.pointerY * 0.04;

        if (composer) {
            composer.render();
        } else {
            renderer.render(scene, camera);
        }
    };

    const tick = (now) => {
        if (state.isDestroyed || prefersReducedMotion || !state.inViewport || document.hidden) {
            state.rafId = 0;
            return;
        }

        const dt = Math.min((now - state.lastTick) / 1000, 0.05);
        state.lastTick = now;
        state.elapsed += dt;

        // Exponential damping for silky pointer, drag & scroll response
        const damp = 1 - Math.exp(-dt * 6.5);
        state.pointerX += (state.pointerTargetX - state.pointerX) * damp;
        state.pointerY += (state.pointerTargetY - state.pointerY) * damp;
        state.dragX += (state.dragTargetX - state.dragX) * damp;
        state.dragY += (state.dragTargetY - state.dragY) * damp;
        state.smoothScroll += (state.scrollProgress - state.smoothScroll) * damp;

        renderFrame(state.elapsed);
        state.rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
        if (state.isDestroyed || prefersReducedMotion || state.rafId || !state.inViewport || document.hidden) return;
        state.lastTick = performance.now();
        state.rafId = window.requestAnimationFrame(tick);
    };

    const stopLoop = () => {
        if (state.rafId) {
            window.cancelAnimationFrame(state.rafId);
            state.rafId = 0;
        }
    };

    // Event listeners (all passive or non-blocking so links, text selection & page scroll stay unaffected)
    const onPointerMove = (e) => {
        const rect = heroSection.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        if (state.isDragging) {
            const dx = e.clientX - state.lastClientX;
            const dy = e.clientY - state.lastClientY;
            state.lastClientX = e.clientX;
            state.lastClientY = e.clientY;
            state.dragTargetY += dx * 0.006;
            state.dragTargetX = Math.max(-0.85, Math.min(0.85, state.dragTargetX + dy * 0.006));
        }

        const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
        state.pointerTargetX = Math.max(-1, Math.min(1, nx));
        state.pointerTargetY = Math.max(-1, Math.min(1, ny));
        if (prefersReducedMotion) renderFrame(0);
    };

    const onPointerLeave = () => {
        state.pointerTargetX = 0;
        state.pointerTargetY = 0;
        state.isDragging = false;
    };

    const onPointerDown = (e) => {
        if (e.pointerType !== 'mouse' || e.button !== 0) return;
        if (e.target && e.target.closest('a, button, input, select, textarea')) return;
        state.isDragging = true;
        state.lastClientX = e.clientX;
        state.lastClientY = e.clientY;
    };

    const onSelectStart = (e) => {
        if (state.isDragging || (e.target && typeof e.target.closest === 'function' && e.target.closest('.hero'))) {
            e.preventDefault();
        }
    };

    const onDragStart = (e) => {
        e.preventDefault();
    };

    const onPointerUp = () => {
        state.isDragging = false;
    };

    const onScroll = () => {
        const rect = heroSection.getBoundingClientRect();
        const height = Math.max(rect.height, 1);
        state.scrollProgress = Math.max(0, Math.min(1, -rect.top / height));
        if (prefersReducedMotion) {
            state.smoothScroll = state.scrollProgress;
            renderFrame(0);
        }
    };

    const onVisibilityChange = () => {
        if (document.hidden) stopLoop();
        else startLoop();
    };

    const onMotionChange = (e) => {
        prefersReducedMotion = Boolean(e.matches);
        if (prefersReducedMotion) {
            stopLoop();
            renderFrame(0);
        } else {
            startLoop();
        }
    };

    const onContextLost = (e) => {
        e.preventDefault();
        stopLoop();
        markWebGLFallback();
    };

    const onResizeWindow = () => {
        handleResize();
        if (prefersReducedMotion || !state.rafId) renderFrame(state.elapsed);
    };

    let resizeObserver = null;
    if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => {
            handleResize();
            if (prefersReducedMotion || !state.rafId) renderFrame(state.elapsed);
        });
        resizeObserver.observe(stageEl);
    }

    let intersectionObserver = null;
    if (typeof IntersectionObserver === 'function') {
        intersectionObserver = new IntersectionObserver(
            (entries) => {
                const entry = entries[0];
                state.inViewport = Boolean(entry && entry.isIntersecting);
                if (state.inViewport) startLoop();
                else stopLoop();
            },
            { threshold: 0.01 }
        );
        intersectionObserver.observe(heroSection);
    }

    heroSection.addEventListener('pointermove', onPointerMove, { passive: true });
    heroSection.addEventListener('pointerleave', onPointerLeave, { passive: true });
    heroSection.addEventListener('pointerdown', onPointerDown, { passive: true });
    heroSection.addEventListener('dragstart', onDragStart);
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResizeWindow, { passive: true });
    document.addEventListener('selectstart', onSelectStart);
    document.addEventListener('visibilitychange', onVisibilityChange);
    canvasEl.addEventListener('webglcontextlost', onContextLost);
    if (motionQuery && typeof motionQuery.addEventListener === 'function') {
        motionQuery.addEventListener('change', onMotionChange);
    }

    // Render initial frame immediately and reveal WebGL layer cleanly
    try {
        renderFrame(0);
        showWebGLReady();
        if (!prefersReducedMotion) startLoop();
    } catch {
        markWebGLFallback();
    }

    let isDisposed = false;
    const destroy = () => {
        if (isDisposed) return;
        isDisposed = true;
        state.isDestroyed = true;
        stopLoop();

        heroSection.removeEventListener('pointermove', onPointerMove);
        heroSection.removeEventListener('pointerleave', onPointerLeave);
        heroSection.removeEventListener('pointerdown', onPointerDown);
        heroSection.removeEventListener('dragstart', onDragStart);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('scroll', onScroll);
        window.removeEventListener('resize', onResizeWindow);
        document.removeEventListener('selectstart', onSelectStart);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        canvasEl.removeEventListener('webglcontextlost', onContextLost);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);

        if (motionQuery && typeof motionQuery.removeEventListener === 'function') {
            motionQuery.removeEventListener('change', onMotionChange);
        }
        if (resizeObserver) resizeObserver.disconnect();
        if (intersectionObserver) intersectionObserver.disconnect();

        for (const d of composerDisposables) {
            if (d && typeof d.dispose === 'function') d.dispose();
        }
        if (renderTarget) renderTarget.dispose();
        for (const g of geometries) g.dispose();
        for (const m of materials) m.dispose();
        for (const t of textures) t.dispose();
        renderer.dispose();
    };

    const onPageHide = (event) => {
        if (event && event.persisted) {
            // Preserve WebGL resources across bfcache navigation
            stopLoop();
            return;
        }
        destroy();
    };

    const onPageShow = (event) => {
        if (isDisposed) {
            mountHero3D(stageEl);
            return;
        }
        if (event && event.persisted) {
            const rect = heroSection.getBoundingClientRect();
            const vh = window.innerHeight || 900;
            const rectBottom = typeof rect.bottom === 'number' ? rect.bottom : rect.top + (rect.height || 0);
            state.inViewport = rectBottom > 0 && rect.top < vh;
            state.isDragging = false;
            state.pointerTargetX = 0;
            state.pointerTargetY = 0;
            handleResize();
            renderFrame(state.elapsed);
            startLoop();
        }
    };

    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);

    return { destroy };
}

// Auto-mount on pages rendering #hero3dStage
const stage = document.getElementById('hero3dStage');
if (stage) {
    mountHero3D(stage);
}
