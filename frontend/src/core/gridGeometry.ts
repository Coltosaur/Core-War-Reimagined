import type { CSSProperties } from 'react';

/** The standard '94 core size: the default ruleset and every rated match. */
export const STANDARD_CORE_SIZE = 8000;

/**
 * The widest the grid canvas renders, in pixels. Matches the CSS max-width,
 * so CSS only ever scales the canvas up or keeps it (never shrinks it into
 * uneven 2-or-3-pixel cells).
 */
const TARGET_RENDER_PX = 700;

/** How a core of `coreSize` cells is laid out on screen. */
export type GridGeometry = {
  coreSize: number;
  cols: number;
  rows: number;
  /** Canvas pixels per cell (CSS then scales the canvas to fit). */
  cellScale: number;
};

/**
 * Lays a core out as a roughly 5:4 grid, row-major from address 0.
 *
 * The four presets all fill their grid exactly: nano 10×8, tiny 32×25,
 * standard 100×80, big 264×210. Other sizes leave a partial last row whose
 * trailing cells map to no address.
 */
export function gridGeometry(coreSize: number): GridGeometry {
  if (!Number.isInteger(coreSize) || coreSize < 1) {
    throw new Error(`invalid core size ${coreSize}`);
  }
  const cols = Math.ceil(Math.sqrt((coreSize * 5) / 4));
  const rows = Math.ceil(coreSize / cols);
  const cellScale = Math.max(1, Math.floor(TARGET_RENDER_PX / cols));
  return { coreSize, cols, rows, cellScale };
}

/** Inline style that gives a `.grid` container this geometry's aspect ratio. */
export function gridStyle(g: GridGeometry): CSSProperties {
  return { '--grid-aspect': `${g.cols} / ${g.rows}` } as CSSProperties;
}

/**
 * The core address under a point in the grid, or -1 if there is none.
 * `width` and `height` are the grid's rendered size: the canvas scales to
 * fit its container, so a cell is not a fixed number of CSS pixels.
 */
export function cellAddressAtPixel(
  g: GridGeometry,
  x: number,
  y: number,
  width: number,
  height: number,
): number {
  if (width <= 0 || height <= 0) return -1;
  const col = Math.floor((x / width) * g.cols);
  const row = Math.floor((y / height) * g.rows);
  if (col < 0 || col >= g.cols || row < 0 || row >= g.rows) return -1;
  const addr = row * g.cols + col;
  return addr < g.coreSize ? addr : -1;
}
