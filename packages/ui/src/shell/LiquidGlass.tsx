import { useLayoutEffect, useMemo, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

/**
 * Liquid Glass lens for Chromium.
 *
 * A lens is a convex bezel around a flat interior. Light that enters the bezel
 * is bent toward the centre of the lens (Snell's law), so the backdrop appears
 * pulled outward at the rim. This module renders that bend as a displacement
 * map (R = horizontal shift, G = vertical shift, 128 = no shift) sized exactly
 * to the element, and exposes it as an SVG filter that CSS applies through
 * `backdrop-filter: url(#id)`. Only Chromium runs SVG filters on the backdrop;
 * other engines keep the plain blur declared in shell.css.
 */

interface LensGeometry {
  width: number;
  height: number;
  radius: number;
}

export interface LiquidGlassLens {
  filterId: string;
  mapUrl: string;
  width: number;
  height: number;
  /** feDisplacementMap scale in CSS px: twice the strongest shift. */
  scale: number;
}

/** Refractive index of the lens material (crown glass). */
const GLASS_IOR = 1.5;
/** Thickness of the slab under the bezel, relative to the bezel height. */
const GLASS_BASE_THICKNESS = 0.35;
/** Canvas pixels per CSS pixel of the displacement map. */
const MAP_DENSITY = 2;
const MAP_CACHE_LIMIT = 96;

/**
 * Sideways shift of a ray that enters the bezel at `t` (0 = outer edge,
 * 1 = where the bezel meets the flat interior), before normalisation. The
 * bezel surface is a convex squircle arc, y = (1 - (1 - t)^4)^(1/4).
 */
function rawBend(t: number): number {
  const x = Math.min(1, Math.max(0.02, t));
  const u = 1 - x;
  const u3 = u * u * u;
  const body = 1 - u3 * u;
  const surfaceHeight = Math.pow(body, 0.25);
  const slope = u3 / Math.pow(body, 0.75);
  const incident = Math.atan(slope);
  const refracted = Math.asin(Math.sin(incident) / GLASS_IOR);
  return (GLASS_BASE_THICKNESS + surfaceHeight) * Math.tan(incident - refracted);
}

function computeBendMax(): number {
  let max = 0;
  for (let i = 0; i <= 200; i += 1) {
    max = Math.max(max, rawBend(i / 200));
  }
  return max > 0 ? max : 1;
}

const BEND_MAX = computeBendMax();

function bezelWidth(geometry: LensGeometry): number {
  return Math.max(3, Math.min(geometry.radius, geometry.height * 0.34));
}

function buildDisplacementMap(geometry: LensGeometry): string | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const { width, height, radius } = geometry;
  const bezel = bezelWidth(geometry);
  const canvasWidth = Math.max(1, Math.round(width * MAP_DENSITY));
  const canvasHeight = Math.max(1, Math.round(height * MAP_DENSITY));
  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const context = canvas.getContext('2d');
  if (!context) {
    return null;
  }
  const image = context.createImageData(canvasWidth, canvasHeight);
  const data = image.data;
  const halfWidth = width / 2;
  const halfHeight = height / 2;

  for (let py = 0; py < canvasHeight; py += 1) {
    const cy = (py + 0.5) / MAP_DENSITY - halfHeight;
    const qy = Math.abs(cy) - (halfHeight - radius);
    const signY = cy < 0 ? -1 : 1;
    for (let px = 0; px < canvasWidth; px += 1) {
      const cx = (px + 0.5) / MAP_DENSITY - halfWidth;
      const qx = Math.abs(cx) - (halfWidth - radius);
      const signX = cx < 0 ? -1 : 1;

      // Distance from the rounded-rectangle edge (positive inside) and the
      // outward edge normal at this pixel.
      let distance: number;
      let normalX = 0;
      let normalY = 0;
      if (qx > 0 && qy > 0) {
        const length = Math.hypot(qx, qy);
        distance = radius - length;
        normalX = (qx / length) * signX;
        normalY = (qy / length) * signY;
      } else if (qx > qy) {
        distance = radius - qx;
        normalX = signX;
      } else {
        distance = radius - qy;
        normalY = signY;
      }

      let red = 128;
      let green = 128;
      if (distance > 0 && distance < bezel) {
        // Sample the backdrop from further inside the lens: shift against the
        // outward normal.
        const bend = rawBend(distance / bezel) / BEND_MAX;
        red = Math.round(128 - normalX * bend * 127);
        green = Math.round(128 - normalY * bend * 127);
      }
      const offset = (py * canvasWidth + px) * 4;
      data[offset] = red;
      data[offset + 1] = green;
      data[offset + 2] = 128;
      data[offset + 3] = 255;
    }
  }

  context.putImageData(image, 0, 0);
  try {
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

const mapCache = new Map<string, string>();

function displacementMapFor(geometry: LensGeometry): string | null {
  const key = `${geometry.width}x${geometry.height}r${geometry.radius}`;
  const cached = mapCache.get(key);
  if (cached) {
    return cached;
  }
  const built = buildDisplacementMap(geometry);
  if (!built) {
    return null;
  }
  if (mapCache.size >= MAP_CACHE_LIMIT) {
    mapCache.clear();
  }
  mapCache.set(key, built);
  return built;
}

let lensBackdropSupport: boolean | null = null;

function supportsLensBackdrop(): boolean {
  if (lensBackdropSupport === null) {
    lensBackdropSupport =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('backdrop-filter', 'url(#lens)') &&
      typeof navigator !== 'undefined' &&
      /Chrom(e|ium)\/\d+/.test(navigator.userAgent);
  }
  return lensBackdropSupport;
}

let lensCounter = 0;

export function useLiquidGlassLens(): [(node: HTMLElement | null) => void, LiquidGlassLens | null] {
  const [filterId] = useState(() => {
    lensCounter += 1;
    return `tilde-lens-${lensCounter}`;
  });
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [geometry, setGeometry] = useState<LensGeometry | null>(null);

  useLayoutEffect(() => {
    if (!node || !supportsLensBackdrop()) {
      setGeometry(null);
      return undefined;
    }
    const measure = (): void => {
      const width = node.offsetWidth;
      const height = node.offsetHeight;
      if (width < 8 || height < 8) {
        return;
      }
      const declared = Number.parseFloat(getComputedStyle(node).borderTopLeftRadius);
      const radius = Math.max(
        0,
        Math.min(Number.isFinite(declared) ? declared : 0, width / 2, height / 2),
      );
      setGeometry((previous) =>
        previous &&
        previous.width === width &&
        previous.height === height &&
        previous.radius === radius
          ? previous
          : { width, height, radius },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    // A displacement map is drawn pixel by pixel and encoded as a PNG. While
    // the window is being resized a tab changes size on every frame, so the
    // map is rebuilt only once the size has stopped changing.
    const settleMs = 140;
    let settleTimer: number | null = null;
    const observer = new ResizeObserver(() => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
      }
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        measure();
      }, settleMs);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
      }
    };
  }, [node]);

  const lens = useMemo<LiquidGlassLens | null>(() => {
    if (!geometry) {
      return null;
    }
    const mapUrl = displacementMapFor(geometry);
    if (!mapUrl) {
      return null;
    }
    return {
      filterId,
      mapUrl,
      width: geometry.width,
      height: geometry.height,
      scale: bezelWidth(geometry) * 1.5,
    };
  }, [geometry, filterId]);

  return [setNode, lens];
}

export interface LiquidGlassLensFilterProps {
  lens: LiquidGlassLens;
}

/**
 * SVG filter of one lens. Red, green and blue are displaced by slightly
 * different amounts, which leaves a faint colour fringe on the bezel, as real
 * glass disperses light.
 */
export function LiquidGlassLensFilter({ lens }: LiquidGlassLensFilterProps) {
  const { filterId, mapUrl, width, height, scale } = lens;
  return (
    <svg className="liquid-glass-defs" width="0" height="0" aria-hidden="true" focusable="false">
      <defs>
        <filter
          id={filterId}
          x="0"
          y="0"
          width="100%"
          height="100%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={mapUrl}
            x={0}
            y={0}
            width={width}
            height={height}
            preserveAspectRatio="none"
            result="lensMap"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="lensMap"
            scale={scale * 1.07}
            xChannelSelector="R"
            yChannelSelector="G"
            result="bentRed"
          />
          <feColorMatrix
            in="bentRed"
            type="matrix"
            values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="red"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="lensMap"
            scale={scale}
            xChannelSelector="R"
            yChannelSelector="G"
            result="bentGreen"
          />
          <feColorMatrix
            in="bentGreen"
            type="matrix"
            values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="green"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="lensMap"
            scale={scale * 0.93}
            xChannelSelector="R"
            yChannelSelector="G"
            result="bentBlue"
          />
          <feColorMatrix
            in="bentBlue"
            type="matrix"
            values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"
            result="blue"
          />
          <feBlend in="red" in2="green" mode="screen" result="redGreen" />
          <feBlend in="redGreen" in2="blue" mode="screen" />
        </filter>
      </defs>
    </svg>
  );
}

/** Writes the pointer position inside the element to `--gx` / `--gy` for the catchlight. */
export function trackGlassPointer(event: ReactPointerEvent<HTMLElement>): void {
  const element = event.currentTarget;
  const rect = element.getBoundingClientRect();
  element.style.setProperty('--gx', `${(event.clientX - rect.left).toFixed(1)}px`);
  element.style.setProperty('--gy', `${(event.clientY - rect.top).toFixed(1)}px`);
}
