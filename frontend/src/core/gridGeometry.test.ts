import { describe, expect, it } from 'vitest';
import { cellAddressAtPixel, gridGeometry, gridStyle, STANDARD_CORE_SIZE } from './gridGeometry';

describe('gridGeometry', () => {
  it.each([
    [80, 10, 8],
    [800, 32, 25],
    [8000, 100, 80],
    [55440, 264, 210],
  ])('lays every preset core (%i) out exactly, about 5:4', (size, cols, rows) => {
    const g = gridGeometry(size);
    expect([g.cols, g.rows]).toEqual([cols, rows]);
    expect(g.cols * g.rows).toBe(size);
  });

  it('keeps the standard grid exactly as it was (100×80 at 7px)', () => {
    expect(gridGeometry(STANDARD_CORE_SIZE)).toEqual({
      coreSize: 8000,
      cols: 100,
      rows: 80,
      cellScale: 7,
    });
  });

  it('always has room for every cell, with at most one partial row', () => {
    for (const size of [1, 7, 81, 999, 8001, 12345, 55441]) {
      const g = gridGeometry(size);
      expect(g.cols * g.rows).toBeGreaterThanOrEqual(size);
      expect(g.cols * (g.rows - 1)).toBeLessThan(size);
      expect(g.cellScale).toBeGreaterThanOrEqual(1);
      // Never wider than the 700px CSS max (unless a cell is already 1px).
      if (g.cols <= 700) expect(g.cols * g.cellScale).toBeLessThanOrEqual(700);
    }
  });

  it('rejects impossible sizes', () => {
    expect(() => gridGeometry(0)).toThrow();
    expect(() => gridGeometry(1.5)).toThrow();
  });

  it('exposes the aspect ratio for CSS', () => {
    expect(gridStyle(gridGeometry(800))).toEqual({ '--grid-aspect': '32 / 25' });
  });
});

describe('cellAddressAtPixel', () => {
  const std = gridGeometry(STANDARD_CORE_SIZE);
  // The grid at its native size: one cell per cellScale pixels.
  const W = std.cols * std.cellScale;
  const H = std.rows * std.cellScale;

  it('maps the top-left pixel to address 0', () => {
    expect(cellAddressAtPixel(std, 0, 0, W, H)).toBe(0);
  });

  it('maps row/col to row * cols + col', () => {
    expect(cellAddressAtPixel(std, std.cellScale * 5, std.cellScale * 2, W, H)).toBe(
      2 * std.cols + 5,
    );
  });

  it('returns -1 outside the grid', () => {
    expect(cellAddressAtPixel(std, -1, 0, W, H)).toBe(-1);
    expect(cellAddressAtPixel(std, 0, -1, W, H)).toBe(-1);
    expect(cellAddressAtPixel(std, W, 0, W, H)).toBe(-1);
    expect(cellAddressAtPixel(std, 0, H, W, H)).toBe(-1);
    expect(cellAddressAtPixel(std, 0, 0, 0, 0)).toBe(-1);
  });

  it('maps the bottom-right pixel to the last address', () => {
    expect(cellAddressAtPixel(std, W - 1, H - 1, W, H)).toBe(STANDARD_CORE_SIZE - 1);
  });

  it('is independent of the rendered size (CSS-scaled grid on a phone)', () => {
    const w = 343;
    const h = (343 * std.rows) / std.cols;
    expect(cellAddressAtPixel(std, (5.5 / std.cols) * w, (2.5 / std.rows) * h, w, h)).toBe(
      2 * std.cols + 5,
    );
  });

  it('follows the geometry of other presets', () => {
    const big = gridGeometry(55440);
    expect(cellAddressAtPixel(big, 999, 999, 1000, 1000)).toBe(55440 - 1);
    const nano = gridGeometry(80);
    expect(cellAddressAtPixel(nano, 15, 15, 100, 80)).toBe(1 * 10 + 1);
  });

  it('maps the unused tail of a partial last row to no address', () => {
    const g = gridGeometry(81); // 11 × 8 = 88 slots for 81 cells
    expect(cellAddressAtPixel(g, 10.5 / 11, 7.5 / 8, 1, 1)).toBe(-1);
    expect(cellAddressAtPixel(g, 2.5 / 11, 7.5 / 8, 1, 1)).toBe(7 * 11 + 2);
  });
});
