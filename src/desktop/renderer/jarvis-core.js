/**
 * JARVIS Golden Holographic AI Core Renderer (Zero-dependency Canvas 2D + 3D projection).
 * Modules implemented:
 *  - ParticleField: depth-layered golden embers orbiting the sphere
 *  - HolographicRings: counter-rotating concentric HUD rings, ticks, segmented energy arcs
 *  - JarvisCore: 3D-projected Fibonacci digital sphere, pulsing energy nucleus, audio-reactive halo
 *
 * Automatically scales for HiDPI displays and pauses cleanly when hidden/minimized or reduced-motion.
 */

const PALETTES = {
  idle: { primary: '#FF9D24', secondary: '#FFB347', gold: '#FFD27A', hot: '#FFF6DE', speed: 1.0 },
  listening: { primary: '#FFB347', secondary: '#FFD27A', gold: '#FFE59E', hot: '#FFFFFF', speed: 1.6 },
  thinking: { primary: '#FF9D24', secondary: '#FFD27A', gold: '#FFE3A0', hot: '#FFF7E4', speed: 2.8 },
  executing: { primary: '#FF8A14', secondary: '#FFB347', gold: '#FFD980', hot: '#FFFDF5', speed: 3.6 },
  speaking: { primary: '#FFA733', secondary: '#FFC861', gold: '#FFE7A3', hot: '#FFFFFF', speed: 2.1 },
  awaiting_approval: { primary: '#F59E0B', secondary: '#FCD34D', gold: '#FEF3C7', hot: '#FFFBEB', speed: 1.3 },
  error: { primary: '#EF4444', secondary: '#FF7849', gold: '#FFB347', hot: '#FFE4D6', speed: 1.2 },
  stopped: { primary: '#DC2626', secondary: '#F97316', gold: '#FCA5A5', hot: '#FEE2E2', speed: 0.4 },
};

function hexToRgba(hex, alpha) {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export class ParticleField {
  constructor(count = 72) {
    this.particles = Array.from({ length: count }, (_, i) => {
      const golden = 2.399963229728653;
      const theta = i * golden;
      return {
        angle: theta,
        radiusFactor: 0.56 + ((i * 37) % 100) / 220,
        z: ((i * 53) % 100) / 50 - 1,
        size: 0.9 + ((i * 19) % 10) * 0.22,
        speed: (0.002 + ((i * 11) % 7) * 0.0009) * (i % 2 === 0 ? 1 : -1),
        alpha: 0.22 + ((i * 29) % 10) * 0.065,
      };
    });
  }

  update(dtScale) {
    for (const p of this.particles) {
      p.angle += p.speed * dtScale;
    }
  }

  draw(ctx, cx, cy, baseRadius, palette, energyBoost) {
    for (const p of this.particles) {
      const r = baseRadius * p.radiusFactor * (1 + energyBoost * 0.08);
      const x = cx + Math.cos(p.angle) * r;
      const y = cy + Math.sin(p.angle) * r * (0.72 + Math.abs(p.z) * 0.28);
      const a = Math.min(0.95, p.alpha * (0.85 + energyBoost * 0.45));
      ctx.fillStyle = hexToRgba(p.z > 0.2 ? palette.gold : palette.primary, a);
      ctx.beginPath();
      ctx.arc(x, y, p.size * (1 + energyBoost * 0.25), 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

export class HolographicRings {
  draw(ctx, cx, cy, R, phase, palette, energyBoost) {
    // 1. Outermost thin geometric ring + cardinal markers
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = hexToRgba(palette.primary, 0.24);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.95, 0, Math.PI * 2);
    ctx.stroke();

    // Rotating calibration ticks (72 fine + 12 major)
    ctx.save();
    ctx.rotate(phase * 0.14);
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * Math.PI * 2;
      const major = i % 6 === 0;
      const inner = R * (major ? 0.85 : 0.89);
      const outer = R * 0.935;
      ctx.strokeStyle = hexToRgba(major ? palette.gold : palette.secondary, major ? 0.72 : 0.26);
      ctx.lineWidth = major ? 1.8 : 1;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
      ctx.lineTo(Math.cos(a) * outer, Math.sin(a) * outer);
      ctx.stroke();
    }
    ctx.restore();

    // 2. Heavy segmented arc ring (counter-rotating)
    ctx.save();
    ctx.rotate(-phase * 0.34);
    ctx.strokeStyle = hexToRgba(palette.secondary, 0.88);
    ctx.lineWidth = 2.8;
    ctx.shadowColor = palette.primary;
    ctx.shadowBlur = 12 + energyBoost * 10;
    const segments = [
      [0, 1.05],
      [1.45, 2.35],
      [2.8, 4.1],
      [4.55, 5.55],
    ];
    for (const [s, e] of segments) {
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.78, s, e);
      ctx.stroke();
    }
    ctx.restore();

    // 3. Dashed golden orbital track + glowing nodes
    ctx.save();
    ctx.rotate(phase * 0.56);
    ctx.strokeStyle = hexToRgba(palette.gold, 0.55);
    ctx.lineWidth = 1.4;
    ctx.setLineDash([12, 8]);
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.69, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 2;
      ctx.fillStyle = palette.hot;
      ctx.shadowColor = palette.gold;
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(Math.cos(a) * R * 0.69, Math.sin(a) * R * 0.69, 3.1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // 4. Inner fine framing ring
    ctx.save();
    ctx.rotate(-phase * 0.78);
    ctx.strokeStyle = hexToRgba(palette.primary, 0.68);
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.58, 0.25, 2.25);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.58, 3.35, 5.35);
    ctx.stroke();
    ctx.restore();

    ctx.restore();
  }
}

export class JarvisCore {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.phase = 0;
    this.rings = new HolographicRings();
    this.particles = new ParticleField(76);
    this.spherePoints = this._createFibonacciSphere(118);
    this.width = 460;
    this.height = 460;
    this.resize();
  }

  _createFibonacciSphere(n) {
    const pts = [];
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n; i++) {
      const y = 1 - (i / (n - 1)) * 2;
      const radius = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = goldenAngle * i;
      pts.push({
        x: Math.cos(theta) * radius,
        y,
        z: Math.sin(theta) * radius,
      });
    }
    return pts;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const cssSize = Math.max(220, Math.min(rect.width || 420, rect.height || 420));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = cssSize;
    this.height = cssSize;
    this.canvas.width = Math.round(cssSize * dpr);
    this.canvas.height = Math.round(cssSize * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  draw({ state = 'idle', audioLevel = 0, speaking = false, paused = false } = {}) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) * 0.47;
    const palette = PALETTES[state] || PALETTES.idle;

    const reactiveLevel = speaking
      ? 0.25 + Math.abs(Math.sin(this.phase * 7.5)) * 0.42
      : Math.min(1, audioLevel * 3.8);
    const energyBoost =
      state === 'executing' ? 0.65
        : state === 'thinking' ? 0.42
          : Math.max(0, reactiveLevel);

    if (!paused) {
      this.phase += 0.012 * palette.speed;
      this.particles.update(palette.speed * (1 + energyBoost * 0.7));
    }

    ctx.clearRect(0, 0, w, h);

    // Ambient volumetric golden bloom
    const ambient = ctx.createRadialGradient(cx, cy, R * 0.06, cx, cy, R * 1.06);
    ambient.addColorStop(0, hexToRgba(palette.gold, 0.34 + energyBoost * 0.16));
    ambient.addColorStop(0.32, hexToRgba(palette.primary, 0.2 + energyBoost * 0.1));
    ambient.addColorStop(0.68, hexToRgba(palette.primary, 0.06));
    ambient.addColorStop(1, 'transparent');
    ctx.fillStyle = ambient;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 1.06, 0, Math.PI * 2);
    ctx.fill();

    // Floating particle cloud
    this.particles.draw(ctx, cx, cy, R, palette, energyBoost);

    // Concentric holographic rings & radial ticks
    this.rings.draw(ctx, cx, cy, R, this.phase, palette, energyBoost);

    // Audio-reactive radial equalizer halo (when listening or speaking)
    if (state === 'listening' || state === 'speaking' || state === 'executing') {
      const bars = 48;
      const baseR = R * 0.49;
      ctx.save();
      ctx.translate(cx, cy);
      for (let i = 0; i < bars; i++) {
        const a = (i / bars) * Math.PI * 2 + this.phase * 0.3;
        const wave = Math.abs(Math.sin(i * 0.55 + this.phase * 6)) * (0.35 + energyBoost * 0.95);
        const len = 3 + wave * (R * 0.09);
        ctx.strokeStyle = hexToRgba(palette.gold, 0.3 + wave * 0.55);
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * baseR, Math.sin(a) * baseR);
        ctx.lineTo(Math.cos(a) * (baseR + len), Math.sin(a) * (baseR + len));
        ctx.stroke();
      }
      ctx.restore();
    }

    // 3D-projected holographic energy sphere (Fibonacci dot matrix + meridian ellipses)
    const sphereR = R * (0.43 + energyBoost * 0.04 + (paused ? 0 : Math.sin(this.phase * 2.1) * 0.01));
    const rotY = this.phase * 0.62;
    const rotX = 0.36 + Math.sin(this.phase * 0.4) * 0.14;
    const cosY = Math.cos(rotY);
    const sinY = Math.sin(rotY);
    const cosX = Math.cos(rotX);
    const sinX = Math.sin(rotX);

    // Subtle longitude wire ellipses
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = hexToRgba(palette.primary, 0.22 + energyBoost * 0.1);
    ctx.lineWidth = 0.9;
    for (let i = 0; i < 4; i++) {
      const rx = sphereR * Math.abs(Math.cos(rotY + (i * Math.PI) / 4));
      ctx.beginPath();
      ctx.ellipse(0, 0, Math.max(4, rx), sphereR, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // Projected sphere points (depth shaded)
    for (const pt of this.spherePoints) {
      const x1 = pt.x * cosY + pt.z * sinY;
      const z1 = -pt.x * sinY + pt.z * cosY;
      const y2 = pt.y * cosX - z1 * sinX;
      const z2 = pt.y * sinX + z1 * cosX;

      const persp = 2.6 / (2.6 - z2 * 0.85);
      const sx = cx + x1 * sphereR * persp;
      const sy = cy + y2 * sphereR * persp;
      const depthAlpha = Math.max(0.14, Math.min(0.95, (z2 + 1.15) * 0.45));
      const dotR = (z2 > 0 ? 1.8 : 1.05) * persp * (1 + energyBoost * 0.2);

      ctx.fillStyle = hexToRgba(z2 > 0.35 ? palette.hot : z2 > -0.1 ? palette.gold : palette.primary, depthAlpha);
      ctx.beginPath();
      ctx.arc(sx, sy, dotR, 0, Math.PI * 2);
      ctx.fill();
    }

    // Central luminous energy nucleus
    const corePulse = paused ? 1 : 0.94 + Math.sin(this.phase * 3.1) * 0.08 + energyBoost * 0.16;
    const coreGlow = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.24 * corePulse);
    coreGlow.addColorStop(0, palette.hot);
    coreGlow.addColorStop(0.28, hexToRgba(palette.gold, 0.92));
    coreGlow.addColorStop(0.62, hexToRgba(palette.primary, 0.36));
    coreGlow.addColorStop(1, 'transparent');
    ctx.fillStyle = coreGlow;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.24 * corePulse, 0, Math.PI * 2);
    ctx.fill();

    // Sharp glowing inner ring around nucleus
    ctx.strokeStyle = hexToRgba(palette.gold, 0.9);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.14 * corePulse, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = palette.hot;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.05 * corePulse, 0, Math.PI * 2);
    ctx.fill();
  }
}
