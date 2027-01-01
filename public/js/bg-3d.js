/* ==========================================================================
   ROINAX GLOBAL — 3D Depth Particle Constellation & Ambient Field (Canvas 2D)
   --------------------------------------------------------------------------
   - Runs across EVERY page behind content (z-index: -1, pointer-events: none).
   - Projects true 3D (x, y, z) cyan/blue/violet particles + fine spatial links
     with eased mouse parallax and cursor ambient light field.
   - Handles browser bfcache (pagehide pause / pageshow resume), tab visibility,
     viewport/device capability scaling, DPR capping, touch fallback, and
     prefers-reduced-motion static mode without interfering with Hero Three.js.
   ========================================================================== */

(() => {
    const TOUCH_FPS_INTERVAL_MS = 1000 / 30;
    const TWO_PI = Math.PI * 2;
    const FOCAL_LENGTH = 540;
    const MAX_DEPTH = 900;

    const PARTICLE_PALETTE = [
        [34, 211, 238],  // Cyan
        [59, 130, 246],  // Electric Blue
        [167, 139, 250]  // Violet
    ];

    function detectCapabilities() {
        const hasMatchMedia = typeof window.matchMedia === 'function';
        const finePointer = hasMatchMedia
            ? window.matchMedia('(hover: hover) and (pointer: fine)')
            : { matches: true };
        const reducedMotion = hasMatchMedia
            ? window.matchMedia('(prefers-reduced-motion: reduce)')
            : { matches: false };

        const isTouchLike = !finePointer.matches ||
            ('ontouchstart' in window && !finePointer.matches);

        const cores = typeof navigator.hardwareConcurrency === 'number'
            ? navigator.hardwareConcurrency
            : 4;
        const memory = typeof navigator.deviceMemory === 'number'
            ? navigator.deviceMemory
            : 4;
        const saveData = Boolean(navigator.connection && navigator.connection.saveData);

        const isLowPower = cores <= 2 || memory <= 2 || saveData;

        return {
            finePointer,
            reducedMotion,
            isTouchLike,
            isLowPower,
            dprCap: isTouchLike ? 1.5 : 2
        };
    }

    function createParticle3D(width, height, layerIdx, seedScale = 1) {
        // Assign 3 depth strata in 3D space (far, mid, near)
        const depthBands = [
            { zMin: 560, zMax: 860, rBase: 2.1, alpha: 0.48, speed: 0.22 },
            { zMin: 260, zMax: 520, rBase: 2.5, alpha: 0.72, speed: 0.34 },
            { zMin: 40,  zMax: 240, rBase: 3.1, alpha: 0.94, speed: 0.48 }
        ];
        const cfg = depthBands[layerIdx] || depthBands[1];
        const z = cfg.zMin + Math.random() * (cfg.zMax - cfg.zMin);
        const spread = 1 + (z / FOCAL_LENGTH) * 0.55;
        const angle = Math.random() * TWO_PI;
        const vMag = (0.55 + Math.random() * 0.65) * cfg.speed * seedScale;
        const color = PARTICLE_PALETTE[Math.floor(Math.random() * PARTICLE_PALETTE.length)];

        return {
            // World offsets centered around viewport center for crisp 3D perspective projection
            x: (Math.random() - 0.5) * width * spread,
            y: (Math.random() - 0.5) * height * spread,
            z,
            vx: Math.cos(angle) * vMag,
            vy: Math.sin(angle) * vMag,
            vz: (Math.random() - 0.5) * 0.45 * seedScale,
            layer: layerIdx,
            rBase: cfg.rBase,
            baseAlpha: cfg.alpha * (0.85 + Math.random() * 0.15),
            color
        };
    }

    function computeParticleBudget(width, height, caps) {
        const area = Math.max(1, width * height);
        if (caps.isLowPower) return 20;
        if (caps.reducedMotion.matches) return 32;
        if (caps.isTouchLike) {
            const touchRaw = Math.round(area / 26000);
            return Math.max(16, Math.min(30, touchRaw));
        }
        const desktopRaw = Math.round(area / 17000);
        return Math.max(36, Math.min(72, desktopRaw));
    }

    function init() {
        const caps = detectCapabilities();
        const cleanups = [];

        document.documentElement.classList.add('rnx-dark-canvas');
        document.body.classList.add('rnx-dark-canvas');

        let stage = document.getElementById('rnxPageBg3d');
        let canvas = null;
        if (!stage) {
            stage = document.createElement('div');
            stage.id = 'rnxPageBg3d';
            stage.className = 'rnx-page-bg3d';
            stage.setAttribute('aria-hidden', 'true');

            canvas = document.createElement('canvas');
            canvas.id = 'rnxParticleCanvas';
            canvas.className = 'rnx-particle-canvas';
            stage.appendChild(canvas);
            document.body.insertBefore(stage, document.body.firstChild);
        } else {
            canvas = document.getElementById('rnxParticleCanvas');
        }

        if (!canvas) return;
        const ctx = canvas.getContext('2d', { alpha: true });
        if (!ctx) return;

        const state = {
            width: 0,
            height: 0,
            dpr: 1,
            particles: [],
            scrollOffset: 0
        };

        const pointer = {
            active: false,
            targetX: (window.innerWidth || 1200) * 0.5,
            targetY: (window.innerHeight || 800) * 0.35,
            smoothX: (window.innerWidth || 1200) * 0.5,
            smoothY: (window.innerHeight || 800) * 0.35,
            targetNx: 0,
            targetNy: 0,
            nx: 0,
            ny: 0,
            targetPresence: 0,
            presence: 0
        };

        function populateParticles(prevW, prevH) {
            const targetCount = computeParticleBudget(state.width, state.height, caps);
            const speedScale = caps.isTouchLike ? 0.72 : 1;

            if (state.particles.length && prevW > 0 && prevH > 0) {
                const sx = state.width / prevW;
                const sy = state.height / prevH;
                for (let i = 0; i < state.particles.length; i++) {
                    state.particles[i].x *= sx;
                    state.particles[i].y *= sy;
                }
            }

            while (state.particles.length < targetCount) {
                const idx = state.particles.length;
                const layer = idx % 3 === 0 ? 2 : idx % 2 === 0 ? 1 : 0;
                state.particles.push(createParticle3D(state.width, state.height, layer, speedScale));
            }
            if (state.particles.length > targetCount) {
                state.particles.length = targetCount;
            }
        }

        function updateTouchCapability() {
            caps.isTouchLike = !caps.finePointer.matches ||
                ('ontouchstart' in window && !caps.finePointer.matches);
            caps.dprCap = caps.isTouchLike ? 1.5 : 2;
        }

        function resize(forceViewport = false) {
            const stageRect = !forceViewport && typeof stage.getBoundingClientRect === 'function'
                ? stage.getBoundingClientRect()
                : null;
            const docW = document.documentElement && document.documentElement.clientWidth;
            const nextW = Math.max(1, Math.round((stageRect && stageRect.width) || docW || window.innerWidth || 1200));
            const nextH = Math.max(1, Math.round((stageRect && stageRect.height) || window.innerHeight || 800));
            const dpr = Math.min(window.devicePixelRatio || 1, caps.dprCap);

            if (nextW === state.width && nextH === state.height && dpr === state.dpr) return;

            const prevW = state.width;
            const prevH = state.height;
            state.width = nextW;
            state.height = nextH;
            state.dpr = dpr;

            canvas.width = Math.round(nextW * dpr);
            canvas.height = Math.round(nextH * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            populateParticles(prevW, prevH);
        }

        function drawFrame(animateStep) {
            if (!state.width || !state.height) return;

            const w = state.width;
            const h = state.height;
            const halfW = w * 0.5;
            const halfH = h * 0.5;
            ctx.clearRect(0, 0, w, h);

            // Eased ambient light field following cursor (desktop fine-pointer)
            if (pointer.active && pointer.presence > 0.01 && !caps.isTouchLike && !caps.isLowPower) {
                const lx = pointer.smoothX;
                const ly = pointer.smoothY;
                const lightRadius = Math.min(440, Math.max(260, w * 0.3));
                const grad = ctx.createRadialGradient(lx, ly, 0, lx, ly, lightRadius);
                grad.addColorStop(0, `rgba(34, 211, 238, ${(0.17 * pointer.presence).toFixed(4)})`);
                grad.addColorStop(0.45, `rgba(99, 102, 241, ${(0.095 * pointer.presence).toFixed(4)})`);
                grad.addColorStop(1, 'rgba(139, 92, 246, 0)');
                ctx.fillStyle = grad;
                ctx.fillRect(0, 0, w, h);
            }

            const count = state.particles.length;
            const maxLinkDist = caps.isTouchLike ? 112 : Math.min(168, Math.max(122, w * 0.11));
            const maxLinkDistSq = maxLinkDist * maxLinkDist;
            const camShiftX = caps.isTouchLike || caps.reducedMotion.matches ? 0 : pointer.nx * 54;
            const camShiftY = caps.isTouchLike || caps.reducedMotion.matches ? 0 : pointer.ny * 36;

            const projX = new Float32Array(count);
            const projY = new Float32Array(count);
            const projScale = new Float32Array(count);

            for (let i = 0; i < count; i++) {
                const p = state.particles[i];
                if (animateStep) {
                    p.x += p.vx * animateStep;
                    p.y += p.vy * animateStep;
                    p.z += p.vz * animateStep;

                    if (p.z < 30) {
                        p.z = MAX_DEPTH - 20;
                        p.x = (Math.random() - 0.5) * w * 1.4;
                        p.y = (Math.random() - 0.5) * h * 1.4;
                    } else if (p.z > MAX_DEPTH) {
                        p.z = 35;
                    }

                    const wrapW = halfW * (1 + (p.z / FOCAL_LENGTH) * 0.65) + 40;
                    const wrapH = halfH * (1 + (p.z / FOCAL_LENGTH) * 0.65) + 40;
                    if (p.x < -wrapW) p.x = wrapW;
                    else if (p.x > wrapW) p.x = -wrapW;
                    if (p.y < -wrapH) p.y = wrapH;
                    else if (p.y > wrapH) p.y = -wrapH;
                }

                const scale = FOCAL_LENGTH / (FOCAL_LENGTH + p.z);
                projScale[i] = scale;
                projX[i] = halfW + (p.x - camShiftX) * scale;
                projY[i] = halfH + (p.y - camShiftY - state.scrollOffset * 0.06) * scale;
            }

            // Fine depth-weighted 3D connections between nearby spatial particles
            const maxLineAlpha = 0.36;
            for (let i = 0; i < count; i++) {
                const a = state.particles[i];
                const ax = projX[i];
                const ay = projY[i];

                for (let j = i + 1; j < count; j++) {
                    const b = state.particles[j];
                    if (Math.abs(a.z - b.z) > 260) continue;

                    const dx = ax - projX[j];
                    const dy = ay - projY[j];
                    const distSq = dx * dx + dy * dy;
                    if (distSq >= maxLinkDistSq) continue;

                    const dist = Math.sqrt(distSq);
                    const fade = 1 - dist / maxLinkDist;
                    const depthFactor = (projScale[i] + projScale[j]) * 0.5;
                    const alpha = fade * depthFactor * maxLineAlpha;
                    if (alpha < 0.016) continue;

                    const c = a.z <= b.z ? a.color : b.color;
                    ctx.beginPath();
                    ctx.strokeStyle = `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha.toFixed(3)})`;
                    ctx.lineWidth = 0.55 + depthFactor * 0.65;
                    ctx.moveTo(ax, ay);
                    ctx.lineTo(projX[j], projY[j]);
                    ctx.stroke();
                }
            }

            // Soft cursor proximity tethers on desktop
            if (pointer.active && pointer.presence > 0.04 && !caps.isTouchLike && !caps.isLowPower) {
                const cursorLinkR = 175;
                const cursorLinkRSq = cursorLinkR * cursorLinkR;
                const lx = pointer.smoothX;
                const ly = pointer.smoothY;
                for (let i = 0; i < count; i++) {
                    const s = projScale[i];
                    if (s < 0.5) continue;
                    const dx = projX[i] - lx;
                    const dy = projY[i] - ly;
                    const dSq = dx * dx + dy * dy;
                    if (dSq >= cursorLinkRSq) continue;
                    const ratio = 1 - Math.sqrt(dSq) / cursorLinkR;
                    const alpha = ratio * pointer.presence * 0.36 * s;
                    if (alpha < 0.016) continue;
                    const c = state.particles[i].color;
                    ctx.beginPath();
                    ctx.strokeStyle = `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha.toFixed(3)})`;
                    ctx.lineWidth = 0.9;
                    ctx.moveTo(projX[i], projY[i]);
                    ctx.lineTo(lx, ly);
                    ctx.stroke();
                }
            }

            // Render depth-projected 3D particles
            for (let i = 0; i < count; i++) {
                const p = state.particles[i];
                const s = projScale[i];
                const px = projX[i];
                const py = projY[i];
                if (px < -24 || px > w + 24 || py < -24 || py > h + 24) continue;

                const radius = Math.max(0.7, p.rBase * s);
                const alpha = Math.min(0.98, p.baseAlpha * (0.45 + s * 0.65));
                const c = p.color;

                if (s > 0.7 && !caps.isLowPower) {
                    ctx.beginPath();
                    ctx.fillStyle = `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${(alpha * 0.24).toFixed(3)})`;
                    ctx.arc(px, py, radius * 2.7, 0, TWO_PI);
                    ctx.fill();
                }

                ctx.beginPath();
                ctx.fillStyle = `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha.toFixed(3)})`;
                ctx.arc(px, py, radius, 0, TWO_PI);
                ctx.fill();
            }
        }

        resize();

        let resizeRaf = null;
        const handleResize = () => {
            if (resizeRaf !== null) return;
            resizeRaf = window.requestAnimationFrame(() => {
                resizeRaf = null;
                resize();
                if (caps.reducedMotion.matches || caps.isLowPower) {
                    drawFrame(0);
                }
            });
        };
        window.addEventListener('resize', handleResize, { passive: true });
        if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
            window.visualViewport.addEventListener('resize', handleResize, { passive: true });
        }
        let stageObserver = null;
        if (typeof window.ResizeObserver === 'function') {
            stageObserver = new ResizeObserver(handleResize);
            stageObserver.observe(stage);
        }
        cleanups.push(() => {
            if (resizeRaf !== null) window.cancelAnimationFrame(resizeRaf);
            window.removeEventListener('resize', handleResize);
            if (window.visualViewport && typeof window.visualViewport.removeEventListener === 'function') {
                window.visualViewport.removeEventListener('resize', handleResize);
            }
            if (stageObserver) stageObserver.disconnect();
        });

        const handleScroll = () => {
            state.scrollOffset = window.scrollY || 0;
            if (caps.reducedMotion.matches || caps.isLowPower) {
                drawFrame(0);
            }
        };
        window.addEventListener('scroll', handleScroll, { passive: true });
        cleanups.push(() => window.removeEventListener('scroll', handleScroll));

        let rafId = null;
        let lastFrameTime = 0;
        let lastTouchDraw = -TOUCH_FPS_INTERVAL_MS;

        const stopLoop = () => {
            if (rafId !== null) {
                window.cancelAnimationFrame(rafId);
                rafId = null;
            }
        };

        const renderStaticSnapshot = () => {
            stopLoop();
            pointer.nx = 0;
            pointer.ny = 0;
            pointer.presence = 0;
            pointer.active = false;
            drawFrame(0);
        };

        const tick = (now) => {
            rafId = null;
            if (document.hidden || caps.reducedMotion.matches || caps.isLowPower) return;

            if (caps.isTouchLike && now - lastTouchDraw < TOUCH_FPS_INTERVAL_MS) {
                rafId = window.requestAnimationFrame(tick);
                return;
            }
            lastTouchDraw = now;

            const dt = lastFrameTime ? Math.min(48, now - lastFrameTime) : 16.67;
            lastFrameTime = now;
            const step = dt / 16.67;

            if (!caps.isTouchLike) {
                pointer.smoothX += (pointer.targetX - pointer.smoothX) * 0.1;
                pointer.smoothY += (pointer.targetY - pointer.smoothY) * 0.1;
                pointer.nx += (pointer.targetNx - pointer.nx) * 0.08;
                pointer.ny += (pointer.targetNy - pointer.ny) * 0.08;
                pointer.presence += (pointer.targetPresence - pointer.presence) * 0.08;
            }

            drawFrame(step);
            rafId = window.requestAnimationFrame(tick);
        };

        const startLoop = () => {
            if (document.hidden || caps.reducedMotion.matches || caps.isLowPower) {
                renderStaticSnapshot();
                return;
            }
            if (rafId === null) {
                lastFrameTime = 0;
                rafId = window.requestAnimationFrame(tick);
            }
        };

        let pointerBound = false;
        const onPointerMove = (e) => {
            if (e.pointerType && e.pointerType !== 'mouse') return;
            const w = window.innerWidth || 1;
            const h = window.innerHeight || 1;
            pointer.active = true;
            pointer.targetX = e.clientX;
            pointer.targetY = e.clientY;
            pointer.targetNx = ((e.clientX / w) - 0.5) * 2;
            pointer.targetNy = ((e.clientY / h) - 0.5) * 2;
            pointer.targetPresence = 1;
        };

        const onMouseLeave = () => {
            pointer.targetNx = 0;
            pointer.targetNy = 0;
            pointer.targetPresence = 0;
        };

        const bindPointerListeners = () => {
            if (pointerBound || caps.isTouchLike || caps.isLowPower || caps.reducedMotion.matches) return;
            window.addEventListener('pointermove', onPointerMove, { passive: true });
            document.addEventListener('mouseleave', onMouseLeave, { passive: true });
            pointerBound = true;
        };

        const unbindPointerListeners = () => {
            if (!pointerBound) return;
            window.removeEventListener('pointermove', onPointerMove);
            document.removeEventListener('mouseleave', onMouseLeave);
            pointerBound = false;
        };

        bindPointerListeners();
        cleanups.push(unbindPointerListeners);

        const onVisibilityChange = () => {
            if (document.hidden) {
                stopLoop();
            } else {
                startLoop();
            }
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));

        const onMotionChange = (e) => {
            if (e.matches) {
                unbindPointerListeners();
                renderStaticSnapshot();
            } else {
                bindPointerListeners();
                startLoop();
            }
        };
        if (typeof caps.reducedMotion.addEventListener === 'function') {
            caps.reducedMotion.addEventListener('change', onMotionChange);
            cleanups.push(() => caps.reducedMotion.removeEventListener('change', onMotionChange));
        }

        const onPointerCapabilityChange = () => {
            updateTouchCapability();
            if (caps.isTouchLike) {
                unbindPointerListeners();
            } else {
                bindPointerListeners();
            }
            resize(true);
            if (caps.reducedMotion.matches || caps.isLowPower) {
                drawFrame(0);
            }
        };
        if (typeof caps.finePointer.addEventListener === 'function') {
            caps.finePointer.addEventListener('change', onPointerCapabilityChange);
            cleanups.push(() => caps.finePointer.removeEventListener('change', onPointerCapabilityChange));
        }

        // Preserve listeners across bfcache page navigation; tear down only on true unload
        const onPageHide = (e) => {
            stopLoop();
            if (!e || !e.persisted) {
                window.removeEventListener('pagehide', onPageHide);
                window.removeEventListener('pageshow', onPageShow);
                cleanups.forEach((fn) => fn());
            }
        };

        const onPageShow = (e) => {
            if (e && e.persisted) {
                resize();
                bindPointerListeners();
                startLoop();
            }
        };

        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onPageShow);

        startLoop();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
