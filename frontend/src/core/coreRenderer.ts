// Pure PixiJS renderer for the core memory grid. No React dependency —
// the React wrapper (App.tsx) calls create/update/destroy imperatively.
//
// Coloring strategy: cells are colored by **which warrior last wrote to
// them** (cell ownership), not by opcode. This is the standard Core War
// visualization approach — it makes bombs visible, shows territory, and
// distinguishes the Imp's trail from the Dwarf's code.
//
// Rendering: an offscreen cols×rows canvas (see gridGeometry) holds one
// pixel per cell. Each
// frame, ownership bytes are mapped to RGBA warrior colors via a flat
// lookup table, written into the canvas's ImageData, then uploaded to a
// PixiJS texture on a single Sprite scaled up with NEAREST filtering.

// Side-effect import: replaces PixiJS's runtime `new Function(...)`
// shader-binding compilation with prebuilt equivalents so the strict
// CSP in frontend/public/_headers (no 'unsafe-eval') runs Pixi unchanged.
// Since @pixi/unsafe-eval@7.1.0 the package self-installs on import —
// the older install(PIXI) API was deprecated.
import '@pixi/unsafe-eval';
import { Application, BaseTexture, Sprite, Texture, SCALE_MODES } from 'pixi.js';
import { colors, hexToNumber } from '../styles/tokens';
import { WARRIOR_FILL } from './warriorColors';
import type { GridGeometry } from './gridGeometry';

// Warrior color palette: index = ownership value from the engine.
// 0 = unowned, 1 = warrior 0, 2 = warrior 1, ...
// Pre-computed as flat RGBA for zero-allocation hot-path access.
const rgb = (hex: string): [number, number, number] => {
  const n = hexToNumber(hex);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
};
const WARRIOR_COLORS: [number, number, number][] = [
  rgb(colors.surface), // 0: unowned
  ...WARRIOR_FILL.map(rgb),
];

const WARRIOR_RGBA = new Uint8Array(WARRIOR_COLORS.length * 4);
for (let i = 0; i < WARRIOR_COLORS.length; i++) {
  const [r, g, b] = WARRIOR_COLORS[i];
  WARRIOR_RGBA[i * 4] = r;
  WARRIOR_RGBA[i * 4 + 1] = g;
  WARRIOR_RGBA[i * 4 + 2] = b;
  WARRIOR_RGBA[i * 4 + 3] = 255;
}

export interface CoreRenderer {
  /** Write ownership colors into the grid. Call once per animation frame. */
  update(ownership: Uint8Array): void;
  /** Tear down the PixiJS app and remove the canvas from the DOM. */
  destroy(): void;
}

export function createCoreRenderer(container: HTMLElement, geometry: GridGeometry): CoreRenderer {
  const { coreSize, cols, rows, cellScale } = geometry;
  const app = new Application({
    width: cols * cellScale,
    height: rows * cellScale,
    backgroundColor: hexToNumber(colors.bg),
    antialias: false,
  });
  container.appendChild(app.view as HTMLCanvasElement);

  // Offscreen canvas: one pixel per core cell.
  const offscreen = document.createElement('canvas');
  offscreen.width = cols;
  offscreen.height = rows;
  const ctx = offscreen.getContext('2d')!;
  const imageData = ctx.createImageData(cols, rows);
  // Slots past the last address (a partial last row) stay the page
  // background, so they read as "not part of the core".
  const [bgR, bgG, bgB] = rgb(colors.bg);
  for (let i = coreSize; i < cols * rows; i++) {
    imageData.data.set([bgR, bgG, bgB, 255], i * 4);
  }

  // PixiJS texture backed by the offscreen canvas.
  const baseTex = BaseTexture.from(offscreen, {
    scaleMode: SCALE_MODES.NEAREST,
  });
  const sprite = new Sprite(new Texture(baseTex));
  sprite.scale.set(cellScale);
  app.stage.addChild(sprite);

  return {
    update(ownership: Uint8Array) {
      const data = imageData.data;
      const n = Math.min(coreSize, ownership.length);
      for (let i = 0; i < n; i++) {
        // Clamp owner to the palette size to avoid OOB reads.
        const owner = Math.min(ownership[i], WARRIOR_COLORS.length - 1);
        const src = owner * 4;
        const dst = i * 4;
        data[dst] = WARRIOR_RGBA[src];
        data[dst + 1] = WARRIOR_RGBA[src + 1];
        data[dst + 2] = WARRIOR_RGBA[src + 2];
        data[dst + 3] = 255;
      }
      ctx.putImageData(imageData, 0, 0);
      baseTex.update();
    },

    destroy() {
      app.destroy(true, { children: true, texture: true, baseTexture: true });
    },
  };
}
