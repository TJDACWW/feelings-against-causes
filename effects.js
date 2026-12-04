// ==========================================
// 🔊 SYNTHESISED SOUND EFFECTS (Web Audio API)
// ==========================================
let audioCtx = null;
let soundEnabled = true;

export function initSoundPreference() {
    try {
        if (localStorage.getItem('fac_sound') === 'off') soundEnabled = false;
    } catch(e){}
    return soundEnabled;
}

export function toggleSoundPreference() {
    soundEnabled = !soundEnabled;
    try { localStorage.setItem('fac_sound', soundEnabled ? 'on' : 'off'); } catch(e){}
    if (soundEnabled) playSfxSelect();
    return soundEnabled;
}

function getAudioCtx() {
    if (!soundEnabled) return null;
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        return audioCtx;
    } catch(e) { return null; }
}

document.addEventListener('pointerdown', () => {
    if (soundEnabled) getAudioCtx();
}, { passive: true });

export function playSfxSelect() {
    try {
        const ctx = getAudioCtx();
        if (!ctx) return;
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(420, now);
        osc.frequency.exponentialRampToValueAtTime(680, now + 0.055);
        gain.gain.setValueAtTime(0.11, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.065);
        osc.connect(gain).connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.07);
    } catch(e){}
}

export function playSfxDraw(count = 1) {
    try {
        const ctx = getAudioCtx();
        if (!ctx) return;
        const bursts = Math.min(count, 4);
        for (let b = 0; b < bursts; b++) {
            const start = ctx.currentTime + (b * 0.075);
            const duration = 0.095;
            const bufferSize = Math.floor(ctx.sampleRate * duration);
            const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
            const data = buffer.getChannelData(0);
            for (let i = 0; i < bufferSize; i++) {
                data[i] = (Math.random() * 2 - 1) * (1 - i / bufferSize);
            }
            const noise = ctx.createBufferSource();
            noise.buffer = buffer;

            const filter = ctx.createBiquadFilter();
            filter.type = 'bandpass';
            filter.frequency.setValueAtTime(900, start);
            filter.frequency.exponentialRampToValueAtTime(2600, start + duration);
            filter.Q.value = 1.4;

            const gain = ctx.createGain();
            gain.gain.setValueAtTime(0.18, start);
            gain.gain.exponentialRampToValueAtTime(0.001, start + duration);

            noise.connect(filter).connect(gain).connect(ctx.destination);
            noise.start(start);
        }
    } catch(e){}
}

export function playSfxPick() {
    try {
        const ctx = getAudioCtx();
        if (!ctx) return;
        [523.25, 659.25].forEach((freq, idx) => {
            const start = ctx.currentTime + idx * 0.08;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, start);
            gain.gain.setValueAtTime(0.12, start);
            gain.gain.exponentialRampToValueAtTime(0.001, start + 0.25);
            osc.connect(gain).connect(ctx.destination);
            osc.start(start);
            osc.stop(start + 0.26);
        });
    } catch(e){}
}

export function playSfxWinSplash() {
    try {
        const ctx = getAudioCtx();
        if (!ctx) return;
        [523.25, 659.25, 783.99, 1046.50].forEach((freq, idx) => {
            const start = ctx.currentTime + idx * 0.085;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(freq, start);
            gain.gain.setValueAtTime(0.14, start);
            gain.gain.exponentialRampToValueAtTime(0.001, start + 0.42);
            osc.connect(gain).connect(ctx.destination);
            osc.start(start);
            osc.stop(start + 0.44);
        });
    } catch(e){}
}

// ==========================================
// 🎉 5 WINNER SPLASHES & 3 SINGLE EFFECTS
// ==========================================
const winnerSplashes = [
    { title: "🌟 Crowd Favourite! 🌟", gradient: "from-amber-400 via-yellow-300 to-amber-500 text-slate-950" },
    { title: "🏆 Grammar Master! 🏆", gradient: "from-emerald-400 via-teal-300 to-emerald-500 text-slate-950" },
    { title: "🔥 Unbeatable Combo! 🔥", gradient: "from-rose-400 via-pink-300 to-fuchsia-400 text-slate-950" },
    { title: "⚡ Pure Genius! ⚡", gradient: "from-sky-400 via-indigo-300 to-violet-400 text-slate-950" },
    { title: "👑 Round Champion! 👑", gradient: "from-lime-300 via-emerald-300 to-cyan-300 text-slate-950" }
];

let lastSplashIndex = -1;
let lastEffectType = null;
let animFrameId = null;

export function pickRandomWinnerSplash() {
    const choices = winnerSplashes.map((_, i) => i).filter(i => i !== lastSplashIndex);
    const idx = choices[Math.floor(Math.random() * choices.length)];
    lastSplashIndex = idx;
    return winnerSplashes[idx];
}

export function triggerSingleCelebrationEffect() {
    const effectPool = ['confetti', 'balloons', 'fireworks'].filter(e => e !== lastEffectType);
    const chosenEffect = effectPool[Math.floor(Math.random() * effectPool.length)];
    lastEffectType = chosenEffect;

    const canvas = document.getElementById('celebrationCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    canvas.classList.remove('hidden');

    if (animFrameId) cancelAnimationFrame(animFrameId);

    const colors = ['#f43f5e', '#fbbf24', '#10b981', '#38bdf8', '#a855f7', '#fb7185', '#4ade80'];
    const startTime = performance.now();

    if (chosenEffect === 'confetti') {
        const confetti = Array.from({ length: 95 }, () => ({
            x: Math.random() * canvas.width,
            y: -20 - Math.random() * 180,
            vx: (Math.random() - 0.5) * 6,
            vy: 3.2 + Math.random() * 4.5,
            size: 6 + Math.random() * 6,
            rot: Math.random() * 360,
            vRot: (Math.random() - 0.5) * 11,
            color: colors[Math.floor(Math.random() * colors.length)]
        }));

        function frameConfetti(now) {
            const elapsed = now - startTime;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.globalAlpha = elapsed > 2700 ? Math.max(0, 1 - (elapsed - 2700) / 800) : 1;

            confetti.forEach(p => {
                p.x += p.vx;
                p.y += p.vy;
                p.rot += p.vRot;
                p.vy *= 0.995;
                ctx.save();
                ctx.translate(p.x, p.y);
                ctx.rotate((p.rot * Math.PI) / 180);
                ctx.fillStyle = p.color;
                ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size * 0.6);
                ctx.restore();
            });

            if (elapsed < 3500) animFrameId = requestAnimationFrame(frameConfetti);
            else { ctx.clearRect(0, 0, canvas.width, canvas.height); canvas.classList.add('hidden'); animFrameId = null; }
        }
        animFrameId = requestAnimationFrame(frameConfetti);

    } else if (chosenEffect === 'balloons') {
        const balloons = Array.from({ length: 12 }, (_, i) => ({
            x: (canvas.width / 13) * (i + 1) + (Math.random() - 0.5) * 20,
            y: canvas.height + 40 + Math.random() * 140,
            vy: -(2.6 + Math.random() * 2.1),
            swayPhase: Math.random() * Math.PI * 2,
            radius: 17 + Math.random() * 10,
            color: colors[i % colors.length]
        }));

        function frameBalloons(now) {
            const elapsed = now - startTime;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.globalAlpha = elapsed > 2800 ? Math.max(0, 1 - (elapsed - 2800) / 800) : 1;

            balloons.forEach(b => {
                b.y += b.vy;
                b.swayPhase += 0.05;
                const bx = b.x + Math.sin(b.swayPhase) * 9;

                ctx.beginPath();
                ctx.moveTo(bx, b.y + b.radius * 1.15);
                ctx.lineTo(bx + Math.sin(b.swayPhase) * 4, b.y + b.radius * 2.5);
                ctx.strokeStyle = 'rgba(255,255,255,0.65)';
                ctx.lineWidth = 1.5;
                ctx.stroke();

                ctx.beginPath();
                ctx.ellipse(bx, b.y, b.radius * 0.85, b.radius * 1.1, 0, 0, Math.PI * 2);
                ctx.fillStyle = b.color;
                ctx.fill();

                ctx.beginPath();
                ctx.ellipse(bx - b.radius * 0.25, b.y - b.radius * 0.35, b.radius * 0.16, b.radius * 0.3, -0.4, 0, Math.PI * 2);
                ctx.fillStyle = 'rgba(255,255,255,0.45)';
                ctx.fill();
            });

            if (elapsed < 3600) animFrameId = requestAnimationFrame(frameBalloons);
            else { ctx.clearRect(0, 0, canvas.width, canvas.height); canvas.classList.add('hidden'); animFrameId = null; }
        }
        animFrameId = requestAnimationFrame(frameBalloons);

    } else {
        const rockets = [0, 350, 750, 1200, 1650].map(delay => ({
            delay,
            exploded: false,
            x: canvas.width * (0.2 + Math.random() * 0.6),
            y: canvas.height + 10,
            targetY: canvas.height * (0.18 + Math.random() * 0.32),
            vy: -10 - Math.random() * 3,
            color: colors[Math.floor(Math.random() * colors.length)]
        }));
        const sparks = [];

        function frameFireworks(now) {
            const elapsed = now - startTime;
            ctx.clearRect(0, 0, canvas.width, canvas.height);

            rockets.forEach(r => {
                if (elapsed < r.delay) return;
                if (!r.exploded) {
                    r.y += r.vy;
                    ctx.beginPath();
                    ctx.arc(r.x, r.y, 3, 0, Math.PI * 2);
                    ctx.fillStyle = '#ffffff';
                    ctx.fill();

                    if (r.y <= r.targetY) {
                        r.exploded = true;
                        for (let i = 0; i < 38; i++) {
                            const ang = (Math.PI * 2 * i) / 38 + Math.random() * 0.15;
                            const spd = 2 + Math.random() * 5.2;
                            sparks.push({
                                x: r.x,
                                y: r.y,
                                vx: Math.cos(ang) * spd,
                                vy: Math.sin(ang) * spd,
                                life: 1,
                                decay: 0.015 + Math.random() * 0.012,
                                color: r.color
                            });
                        }
                    }
                }
            });

            for (let i = sparks.length - 1; i >= 0; i--) {
                const s = sparks[i];
                s.x += s.vx;
                s.y += s.vy;
                s.vy += 0.09;
                s.vx *= 0.985;
                s.life -= s.decay;
                if (s.life <= 0) {
                    sparks.splice(i, 1);
                    continue;
                }
                ctx.globalAlpha = s.life;
                ctx.beginPath();
                ctx.arc(s.x, s.y, 2.8, 0, Math.PI * 2);
                ctx.fillStyle = s.color;
                ctx.fill();
            }
            ctx.globalAlpha = 1;

            if (elapsed < 3700) animFrameId = requestAnimationFrame(frameFireworks);
            else { ctx.clearRect(0, 0, canvas.width, canvas.height); canvas.classList.add('hidden'); animFrameId = null; }
        }
        animFrameId = requestAnimationFrame(frameFireworks);
    }
}