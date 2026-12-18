/**
 * 中山路雷达 — a GTA-style circular radar for the food street.
 *
 * The base HUD (gta7's) already draws a square map, but it is a *city* map:
 * `city.roadCenters` plus `city.buildings`. On 中山路 — one 300 m street,
 * nine metres wide — that map is a single grey line with a dot on it. It says
 * nothing about where the shops are, who owes you money, where the cops are,
 * or which way the job is.
 *
 * This is a player-centred radar instead:
 *   • heading-up: the street turns under you, the way GTA's does;
 *   • the carriageway, the 骑楼 shop rows and the dead-end alley are drawn as
 *     real shapes, taken from the city layout rather than guessed;
 *   • shops, stalls, people, debtors, cars and police are blips;
 *   • the mission waypoint is pinned to the rim with an arrow when it is
 *     further away than the radar reaches.
 *
 * The geometry is a pure function of (position, heading, blips), so it is
 * unit-tested without a DOM; only the painting touches canvas.
 */

/** How a blip is drawn. Kept small on purpose — the radar is 168 px wide. */
export type RadarBlipKind =
  | 'shop'
  | 'shopBroken'
  | 'stall'
  | 'person'
  | 'debtor'
  | 'car'
  | 'police';

export interface RadarBlip {
  x: number;
  z: number;
  kind: RadarBlipKind;
  /** Heading in radians. Vehicles get a direction arrow. */
  heading?: number;
}

/** A rectangle of the street in world space, painted as a flat shape. */
export interface RadarRect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  tone: 'road' | 'block' | 'alley';
}

export interface RadarState {
  /** The player (or the car they are in). */
  x: number;
  z: number;
  heading: number;
  /** Wanted stars, 0–5. A wanted player gets a red rim. */
  stars: number;
  blips: RadarBlip[];
  /** The current job's destination, if there is one. */
  waypoint: { x: number; z: number } | null;
  /** Static street shapes. */
  geometry: RadarRect[];
  /** Seconds, for the pulsing blips. */
  time: number;
}

/** Radar size in CSS pixels. */
export const RADAR_SIZE = 168;
/** How far the radar reaches from the player, in metres. */
export const RADAR_METRES = 84;

export interface RadarFrame {
  /** Centre of the canvas, in pixels. */
  cx: number;
  cy: number;
  /** Pixels per metre. */
  scale: number;
  /** Where the player is, in world space. */
  ox: number;
  oz: number;
  /** Unit vector the player faces. */
  fx: number;
  fz: number;
  /** Unit vector to the player's right. */
  rx: number;
  rz: number;
}

/**
 * Build the frame the radar paints into.
 *
 * Forward is `(cos heading, -sin heading)` — the same convention as the rest
 * of the game (`player.heading` is a yaw where 0 points along +X, and a
 * character's local +X is its nose). Right is forward turned by -90° in the
 * x-z plane, so facing +X puts your right hand on +Z.
 */
export function radarFrame(
  x: number,
  z: number,
  heading: number,
  size: number = RADAR_SIZE,
  metres: number = RADAR_METRES,
): RadarFrame {
  const fx = Math.cos(heading);
  const fz = -Math.sin(heading);
  return {
    cx: size / 2,
    cy: size / 2,
    scale: size / 2 / metres,
    ox: x,
    oz: z,
    fx,
    fz,
    rx: -fz,
    rz: fx,
  };
}

export interface RadarPoint {
  /** Pixel position on the radar canvas. */
  x: number;
  y: number;
  /** Metres ahead of the player (negative = behind). */
  ahead: number;
  /** Metres to the player's right (negative = left). */
  side: number;
  /** Straight-line distance in metres. */
  dist: number;
}

/** Project a world position onto the radar canvas. */
export function radarPoint(frame: RadarFrame, wx: number, wz: number): RadarPoint {
  const dx = wx - frame.ox;
  const dz = wz - frame.oz;
  const ahead = dx * frame.fx + dz * frame.fz;
  const side = dx * frame.rx + dz * frame.rz;
  return {
    x: frame.cx + side * frame.scale,
    y: frame.cy - ahead * frame.scale,
    ahead,
    side,
    dist: Math.hypot(dx, dz),
  };
}

/**
 * Pull a point back onto the rim of the radar, so an off-screen waypoint can
 * still be shown as an arrow pointing at it.
 */
export function clampToRim(point: RadarPoint, radius: number): { x: number; y: number; angle: number } {
  const dx = point.x - RADAR_SIZE / 2;
  const dy = point.y - RADAR_SIZE / 2;
  const len = Math.hypot(dx, dy);
  if (len <= radius || len < 1e-6) {
    return { x: point.x, y: point.y, angle: 0 };
  }
  const k = radius / len;
  return {
    x: RADAR_SIZE / 2 + dx * k,
    y: RADAR_SIZE / 2 + dy * k,
    angle: Math.atan2(dy, dx),
  };
}

const COLORS: Record<RadarBlipKind, string> = {
  shop: '#ffd24a',
  shopBroken: '#8a3a33',
  stall: '#7fe3d4',
  person: 'rgba(233,238,247,.5)',
  debtor: '#ffd24a',
  car: '#e8ecf5',
  police: '#ff5a4a',
};

/**
 * The radar widget. Owns its canvas; the HUD decides where it sits.
 */
export class NnMinimap {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly size: number;
  private paintedAt = -1;

  constructor(size: number = RADAR_SIZE) {
    this.size = size;
    this.canvas = document.createElement('canvas');
    this.canvas.width = size;
    this.canvas.height = size;
    this.canvas.style.cssText =
      `position:absolute;left:50%;bottom:18px;transform:translateX(-50%);` +
      'border-radius:50%;pointer-events:none;';
    this.ctx = this.canvas.getContext('2d')!;
  }

  /** Repaint. Throttled — the radar does not need 60 Hz. */
  draw(state: RadarState, now: number): void {
    if (now - this.paintedAt < 0.05) return;
    this.paintedAt = now;
    const ctx = this.ctx;
    const s = this.size;
    const r = s / 2 - 1;

    ctx.clearRect(0, 0, s, s);

    // The dish itself.
    ctx.save();
    ctx.beginPath();
    ctx.arc(r, r, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(8,10,16,.62)';
    ctx.fill();
    ctx.clip();

    const frame = radarFrame(state.x, state.z, state.heading, s);

    // Street shapes.
    for (const rect of state.geometry) {
      this.fillRect(ctx, frame, rect);
    }

    // Blips.
    for (const blip of state.blips) {
      const p = radarPoint(frame, blip.x, blip.z);
      const color = COLORS[blip.kind];
      if (blip.kind === 'shop' || blip.kind === 'shopBroken' || blip.kind === 'stall') {
        ctx.fillStyle = color;
        ctx.fillRect(p.x - 1.5, p.y - 1.5, 3, 3);
      } else if (blip.kind === 'debtor') {
        // The one blip worth finding at a glance: a street neighbour who owes
        // you money gets a ring that pulses.
        const pulse = 3 + Math.sin(state.time * 4) * 1.6;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 2.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,210,74,.75)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, pulse + 2, 0, Math.PI * 2);
        ctx.stroke();
      } else if (blip.kind === 'person') {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Cars and police: a dot with a heading tick.
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, blip.kind === 'police' ? 2.6 : 2, 0, Math.PI * 2);
        ctx.fill();
        if (blip.kind === 'police' && state.stars > 0) {
          const pulse = 4 + Math.sin(state.time * 6) * 2;
          ctx.strokeStyle = 'rgba(255,90,74,.8)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(p.x, p.y, pulse + 2, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }

    // The job's destination.
    if (state.waypoint) {
      const p = radarPoint(frame, state.waypoint.x, state.waypoint.z);
      const rim = clampToRim(p, r - 7);
      const off = p.dist * frame.scale > r - 7;
      ctx.fillStyle = '#ffd24a';
      ctx.strokeStyle = 'rgba(20,16,10,.9)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      if (off) {
        // Off the radar: a chevron on the rim, pointing at it.
        const a = rim.angle;
        const ax = Math.cos(a);
        const ay = Math.sin(a);
        ctx.moveTo(rim.x + ax * 6, rim.y + ay * 6);
        ctx.lineTo(rim.x - ay * 4 - ax * 3, rim.y + ax * 4 - ay * 3);
        ctx.lineTo(rim.x + ay * 4 - ax * 3, rim.y - ax * 4 - ay * 3);
      } else {
        ctx.moveTo(p.x, p.y - 4);
        ctx.lineTo(p.x + 4, p.y);
        ctx.lineTo(p.x, p.y + 4);
        ctx.lineTo(p.x - 4, p.y);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // The player, dead centre, pointing up.
    ctx.fillStyle = '#54c8ff';
    ctx.strokeStyle = 'rgba(6,10,18,.9)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(r, r - 7);
    ctx.lineTo(r - 5, r + 5);
    ctx.lineTo(r, r + 2.5);
    ctx.lineTo(r + 5, r + 5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.restore();

    // The rim. Red while the cops are after you.
    ctx.beginPath();
    ctx.arc(r, r, r - 0.5, 0, Math.PI * 2);
    ctx.strokeStyle = state.stars > 0 ? 'rgba(255,90,74,.9)' : 'rgba(255,255,255,.22)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  private fillRect(ctx: CanvasRenderingContext2D, frame: RadarFrame, rect: RadarRect): void {
    const corners: [number, number][] = [
      [rect.minX, rect.minZ],
      [rect.maxX, rect.minZ],
      [rect.maxX, rect.maxZ],
      [rect.minX, rect.maxZ],
    ];
    ctx.beginPath();
    for (let i = 0; i < corners.length; i++) {
      const p = radarPoint(frame, corners[i][0], corners[i][1]);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.closePath();
    ctx.fillStyle =
      rect.tone === 'road'
        ? 'rgba(158,178,214,.46)'
        : rect.tone === 'alley'
          ? 'rgba(120,140,178,.34)'
          : 'rgba(58,68,88,.62)';
    ctx.fill();
  }
}