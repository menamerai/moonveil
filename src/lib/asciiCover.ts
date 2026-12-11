export interface AsciiBookInput {
  id: string;
  title: string;
  author: string;
  coverThumb: string;
  coverUrl: string;
}

export interface SampledCover {
  cols: number;
  rows: number;
  lum: Float32Array;
}

export interface SpineCanvasBinding {
  bookId: string;
  faceCanvas: HTMLCanvasElement;
  sideCanvas: HTMLCanvasElement;
  seed: number;
  phaseOffset: number;
}

interface ResolvedSpineSlot {
  binding: SpineCanvasBinding;
  faceCtx: CanvasRenderingContext2D;
  sideCtx: CanvasRenderingContext2D;
  faceW: number;
  faceH: number;
  sideW: number;
  sideH: number;
  dpr: number;
}

const COLS = 48;
const ROWS = 50;
const SPINE_FACE_COLS = 10;
const SPINE_SIDE_COLS = 4;
const SPINE_ROWS = 48;
const RAMP = " .,:;-~=+*#%@";
const SPINE_RAMP = " .,:;-~=+";
const DECODE_DURATION_MS = 520;
const FRAME_INTERVAL_MS = 38;

const sampleCache = new Map<string, SampledCover>();
const inflightCache = new Map<string, Promise<SampledCover | null>>();

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function loadCorsImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load cover: ${url}`));
    img.src = url;
  });
}

function sampleImageToGrid(img: HTMLImageElement): SampledCover {
  const off = document.createElement("canvas");
  off.width = COLS;
  off.height = ROWS;
  const ctx = off.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("2D context unavailable");
  }

  // Cover-fit image preserving natural aspect ratio (book covers are ~2:3)
  const targetRatio = 2 / 3;
  const imgRatio = img.naturalWidth / Math.max(img.naturalHeight, 1);
  let sx = 0;
  let sy = 0;
  let sw = img.naturalWidth;
  let sh = img.naturalHeight;

  if (imgRatio > targetRatio) {
    sw = img.naturalHeight * targetRatio;
    sx = (img.naturalWidth - sw) / 2;
  } else if (imgRatio < targetRatio) {
    sh = img.naturalWidth / targetRatio;
    sy = (img.naturalHeight - sh) / 2;
  }

  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, COLS, ROWS);
  const { data } = ctx.getImageData(0, 0, COLS, ROWS);

  const total = COLS * ROWS;
  const rawLum = new Float32Array(total);

  for (let i = 0; i < total; i++) {
    const p = i * 4;
    rawLum[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) / 255;
  }

  // Percentile contrast normalization so every cover stays crisp and recognizable
  const sorted = Array.from(rawLum).sort((a, b) => a - b);
  const pLow = sorted[Math.floor(total * 0.04)] ?? 0;
  const pHigh = sorted[Math.floor(total * 0.96)] ?? 1;
  const span = Math.max(pHigh - pLow, 0.18);

  const normLum = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const stretched = clamp((rawLum[i] - pLow) / span, 0, 1);
    normLum[i] = Math.pow(stretched, 0.9);
  }

  // Gentle unsharp mask to preserve cover silhouettes and title letterforms
  const sharpLum = new Float32Array(total);
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const idx = y * COLS + x;
      let sum = 0;
      let count = 0;
      if (x > 0) {
        sum += normLum[idx - 1];
        count++;
      }
      if (x < COLS - 1) {
        sum += normLum[idx + 1];
        count++;
      }
      if (y > 0) {
        sum += normLum[idx - COLS];
        count++;
      }
      if (y < ROWS - 1) {
        sum += normLum[idx + COLS];
        count++;
      }
      const avg = count > 0 ? sum / count : normLum[idx];
      sharpLum[idx] = clamp(normLum[idx] + 0.36 * (normLum[idx] - avg), 0, 1);
    }
  }

  return {
    cols: COLS,
    rows: ROWS,
    lum: sharpLum,
  };
}

export function preloadCoverSample(book: AsciiBookInput): Promise<SampledCover | null> {
  const cached = sampleCache.get(book.id);
  if (cached) return Promise.resolve(cached);

  const existing = inflightCache.get(book.id);
  if (existing) return existing;

  const promise = (async () => {
    const urls = [book.coverThumb, book.coverUrl].filter(Boolean);
    for (const url of urls) {
      try {
        const img = await loadCorsImage(url);
        const sampled = sampleImageToGrid(img);
        sampleCache.set(book.id, sampled);
        return sampled;
      } catch {
        // Try next URL
      }
    }
    return null;
  })().finally(() => {
    inflightCache.delete(book.id);
  });

  inflightCache.set(book.id, promise);
  return promise;
}

function computeGlyphColor(val: number, alphaScale: number, highlightBoost = 0): string {
  const alpha = clamp((0.16 + val * 0.84) * alphaScale + highlightBoost, 0.08, 1);
  if (highlightBoost > 0) {
    return `rgba(236, 228, 210, ${alpha.toFixed(2)})`;
  }
  return `rgba(221, 211, 188, ${alpha.toFixed(2)})`;
}

export class AsciiCoverRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private currentBook: AsciiBookInput | null = null;
  private currentSample: SampledCover | null = null;
  private spineSlots: ResolvedSpineSlot[] = [];
  private rafId: number | null = null;
  private lastFrameTime = 0;
  private decodeStart = 0;
  private visible = true;
  private reducedMotion = false;
  private pointerCellX = -999;
  private pointerCellY = -999;
  private width = 0;
  private height = 0;
  private dpr = 1;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    this.ctx = ctx;
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.resize();
    this.bindEvents();
  }

  private bindEvents(): void {
    const ro = new ResizeObserver(() => {
      this.resize();
      this.resizeSpines();
      this.drawAll(performance.now());
    });
    ro.observe(this.canvas);

    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        this.visible = Boolean(entry?.isIntersecting);
        if (this.visible) {
          this.ensureLoop();
        } else {
          this.stopLoop();
        }
      },
      { threshold: 0.05 }
    );
    io.observe(this.canvas);

    this.canvas.addEventListener("pointermove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      this.pointerCellX = ((e.clientX - rect.left) / rect.width) * COLS;
      this.pointerCellY = ((e.clientY - rect.top) / rect.height) * ROWS;
    });

    this.canvas.addEventListener("pointerleave", () => {
      this.pointerCellX = -999;
      this.pointerCellY = -999;
    });
  }

  public resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
  }

  public resizeSpines(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const slot of this.spineSlots) {
      slot.dpr = dpr;
      const fRect = slot.binding.faceCanvas.getBoundingClientRect();
      if (fRect.width >= 4 && fRect.height >= 10) {
        slot.faceW = fRect.width;
        slot.faceH = fRect.height;
        const fw = Math.round(fRect.width * dpr);
        const fh = Math.round(fRect.height * dpr);
        if (slot.binding.faceCanvas.width !== fw || slot.binding.faceCanvas.height !== fh) {
          slot.binding.faceCanvas.width = fw;
          slot.binding.faceCanvas.height = fh;
        }
      }
      const sRect = slot.binding.sideCanvas.getBoundingClientRect();
      if (sRect.width >= 4 && sRect.height >= 10) {
        slot.sideW = sRect.width;
        slot.sideH = sRect.height;
        const sw = Math.round(sRect.width * dpr);
        const sh = Math.round(sRect.height * dpr);
        if (slot.binding.sideCanvas.width !== sw || slot.binding.sideCanvas.height !== sh) {
          slot.binding.sideCanvas.width = sw;
          slot.binding.sideCanvas.height = sh;
        }
      }
    }
  }

  public setSpines(bindings: SpineCanvasBinding[]): void {
    const resolved: ResolvedSpineSlot[] = [];
    for (const binding of bindings) {
      const faceCtx = binding.faceCanvas.getContext("2d");
      const sideCtx = binding.sideCanvas.getContext("2d");
      if (!faceCtx || !sideCtx) continue;
      resolved.push({
        binding,
        faceCtx,
        sideCtx,
        faceW: 0,
        faceH: 0,
        sideW: 0,
        sideH: 0,
        dpr: Math.min(window.devicePixelRatio || 1, 2),
      });
    }
    this.spineSlots = resolved;
    this.resizeSpines();
    this.drawAll(performance.now());
    this.ensureLoop();
  }

  public setBook(book: AsciiBookInput, neighbors: AsciiBookInput[] = []): void {
    this.currentBook = book;
    this.decodeStart = performance.now();

    const cached = sampleCache.get(book.id) ?? null;
    this.currentSample = cached;

    if (!cached) {
      preloadCoverSample(book).then((sampled) => {
        if (!sampled) return;
        if (this.currentBook?.id === book.id) {
          this.currentSample = sampled;
          this.decodeStart = performance.now();
          this.drawAll(performance.now());
          this.ensureLoop();
        }
      });
    }

    for (const neighbor of neighbors) {
      preloadCoverSample(neighbor);
    }

    this.drawAll(performance.now());
    this.ensureLoop();
  }

  private ensureLoop(): void {
    if (this.reducedMotion) return;
    if (this.rafId !== null || !this.visible) return;
    const tick = (now: number) => {
      if (!this.visible) {
        this.rafId = null;
        return;
      }
      if (now - this.lastFrameTime >= FRAME_INTERVAL_MS) {
        this.lastFrameTime = now;
        this.drawAll(now);
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private drawAll(now: number): void {
    this.drawFeaturedFrame(now);
    this.drawSpineFrames(now);
  }

  private drawFallback(now: number): void {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const padX = 12;
    const padY = 12;
    const innerW = w - padX * 2;
    const innerH = h - padY * 2;
    const cellW = innerW / COLS;
    const cellH = innerH / ROWS;
    const fontSize = Math.max(6, Math.min(cellH * 0.92, cellW * 1.65));
    const t = now * 0.001;

    ctx.font = `500 ${fontSize}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (let y = 0; y < ROWS; y++) {
      for (let x = 0; x < COLS; x++) {
        const isBorder = x === 0 || x === COLS - 1 || y === 0 || y === ROWS - 1;
        let ch = "";
        let alpha = 0.25;

        if (isBorder) {
          if ((x === 0 || x === COLS - 1) && (y === 0 || y === ROWS - 1)) ch = "+";
          else if (y === 0 || y === ROWS - 1) ch = "-";
          else ch = "|";
          alpha = 0.35;
        } else {
          const wave = Math.sin(x * 0.28 + t * 2) * Math.cos(y * 0.24 - t * 1.5);
          if (wave > 0.35) {
            ch = wave > 0.72 ? ":" : ".";
            alpha = 0.16 + wave * 0.22;
          }
        }

        if (!ch) continue;
        ctx.fillStyle = `rgba(221, 211, 188, ${alpha.toFixed(2)})`;
        ctx.fillText(ch, padX + (x + 0.5) * cellW, padY + (y + 0.5) * cellH);
      }
    }
  }

  private drawFeaturedFrame(now: number): void {
    if (this.width < 10 || this.height < 10) return;

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    ctx.fillStyle = "#0a0907";
    ctx.fillRect(0, 0, this.width, this.height);

    const sample = this.currentSample;
    if (!sample) {
      this.drawFallback(now);
      ctx.restore();
      return;
    }

    const padX = 10;
    const padY = 10;
    const innerW = this.width - padX * 2;
    const innerH = this.height - padY * 2;
    const cellW = innerW / sample.cols;
    const cellH = innerH / sample.rows;
    const fontSize = Math.max(6, Math.min(cellH * 0.98, cellW * 1.68));

    ctx.font = `500 ${fontSize}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const t = this.reducedMotion ? 0 : now * 0.001;
    const elapsed = this.reducedMotion ? DECODE_DURATION_MS + 1 : now - this.decodeStart;
    const decoding = elapsed < DECODE_DURATION_MS;
    const sweepRow = decoding
      ? (elapsed / DECODE_DURATION_MS) * (sample.rows + 6)
      : sample.rows + 10;

    const rampMax = RAMP.length - 1;
    const hasPointer = this.pointerCellX > -50 && this.pointerCellY > -50;

    for (let y = 0; y < sample.rows; y++) {
      const py = padY + (y + 0.5) * cellH;
      const inSweepBand = decoding && y >= sweepRow - 4.5 && y <= sweepRow;
      const belowSweep = decoding && y > sweepRow;

      for (let x = 0; x < sample.cols; x++) {
        const idx = y * sample.cols + x;
        const px = padX + (x + 0.5) * cellW;

        if (belowSweep) {
          if ((x + y) % 3 === 0) {
            ctx.fillStyle = "rgba(118, 110, 97, 0.16)";
            ctx.fillText(".", px, py);
          }
          continue;
        }

        const base = sample.lum[idx];

        let val = base;
        if (!this.reducedMotion && base > 0.07) {
          const wave =
            Math.sin(x * 0.21 + t * 1.15) * Math.cos(y * 0.17 - t * 0.78) +
            0.42 * Math.sin((x - y) * 0.13 + t * 0.58);
          val += wave * 0.055;
        }

        if (hasPointer) {
          const dx = x - this.pointerCellX;
          const dy = y - this.pointerCellY;
          const distSq = dx * dx + dy * dy;
          if (distSq < 64) {
            val += (1 - Math.sqrt(distSq) / 8) * 0.14;
          }
        }

        if (inSweepBand) {
          const flicker = Math.abs(Math.sin(x * 12.9898 + y * 78.233 + now * 0.03));
          val = clamp(base + 0.22 * flicker, 0.18, 1);
        } else {
          val = clamp(val, 0, 1);
        }

        const charIndex = Math.round(val * rampMax);
        if (charIndex <= 0) continue;

        ctx.fillStyle = computeGlyphColor(val, 1, inSweepBand ? 0.18 : 0);
        ctx.fillText(RAMP[charIndex], px, py);
      }
    }

    ctx.restore();
  }

  private drawProceduralSpineFace(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    dpr: number,
    seed: number,
    phaseOffset: number,
    t: number
  ): void {
    if (w < 4 || h < 10) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const padX = 3;
    const padY = 6;
    const innerW = Math.max(w - padX * 2, 2);
    const innerH = Math.max(h - padY * 2, 10);
    const cellW = innerW / SPINE_FACE_COLS;
    const cellH = innerH / SPINE_ROWS;
    const fontSize = Math.max(5.5, Math.min(cellH * 0.94, cellW * 1.55));

    ctx.font = `500 ${fontSize}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    // Unique per-book wave frequencies & ornamental headband rows
    const freqX = 0.42 + (seed % 7) * 0.07;
    const freqY = 0.16 + ((seed >>> 3) % 5) * 0.035;
    const tilt = ((seed >>> 6) % 2 === 0 ? 1 : -1) * (0.08 + ((seed >>> 7) % 4) * 0.03);
    const bandTop = 2 + (seed % 2);
    const bandBot = SPINE_ROWS - 3 - ((seed >>> 2) % 2);
    const rampMax = SPINE_RAMP.length - 1;

    for (let y = 0; y < SPINE_ROWS; y++) {
      const py = padY + (y + 0.5) * cellH;
      const isBand = y === bandTop || y === bandBot;

      for (let x = 0; x < SPINE_FACE_COLS; x++) {
        const px = padX + (x + 0.5) * cellW;
        const isCorner = isBand && (x === 0 || x === SPINE_FACE_COLS - 1);

        if (isCorner) {
          ctx.fillStyle = "rgba(221, 211, 188, 0.34)";
          ctx.fillText("+", px, py);
          continue;
        }

        if (isBand) {
          ctx.fillStyle = "rgba(221, 211, 188, 0.24)";
          ctx.fillText("-", px, py);
          continue;
        }

        // Subtle organic monochrome ASCII weave drifting smoothly across the spine
        const wave =
          Math.sin(x * freqX + y * tilt + t * 0.9 + phaseOffset) *
            Math.cos(y * freqY - t * 0.65 + phaseOffset * 0.5) +
          0.45 * Math.sin((x - y * 0.35) * 0.38 + t * 0.5 + seed * 0.13);

        const norm = clamp((wave + 1.45) / 2.9, 0, 1);
        // Keep interior airy so the spine feels like fine ASCII etching without cluttering title text
        const shaped = Math.pow(norm, 1.85);
        const charIndex = Math.round(shaped * rampMax);
        if (charIndex <= 0) continue;

        const alpha = 0.1 + shaped * 0.34;
        ctx.fillStyle = `rgba(221, 211, 188, ${alpha.toFixed(2)})`;
        ctx.fillText(SPINE_RAMP[charIndex], px, py);
      }
    }

    ctx.restore();
  }

  private drawProceduralSpineSide(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    dpr: number,
    seed: number,
    phaseOffset: number,
    t: number
  ): void {
    if (w < 4 || h < 10) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const padX = 1;
    const padY = 6;
    const innerW = Math.max(w - padX * 2, 2);
    const innerH = Math.max(h - padY * 2, 10);
    const cellW = innerW / SPINE_SIDE_COLS;
    const cellH = innerH / SPINE_ROWS;
    const fontSize = Math.max(5.5, Math.min(cellH * 0.92, cellW * 1.6));

    ctx.font = `500 ${fontSize}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (let y = 0; y < SPINE_ROWS; y++) {
      const py = padY + (y + 0.5) * cellH;
      for (let x = 0; x < SPINE_SIDE_COLS; x++) {
        const px = padX + (x + 0.5) * cellW;
        const wave = Math.sin(y * 0.22 - t * 0.8 + x * 0.9 + phaseOffset + seed * 0.1);
        const ch = x % 2 === 0 ? (wave > 0.2 ? "|" : ":") : wave > 0.35 ? ":" : ".";
        const alpha = 0.12 + (wave + 1) * 0.5 * 0.22;
        ctx.fillStyle = `rgba(221, 211, 188, ${alpha.toFixed(2)})`;
        ctx.fillText(ch, px, py);
      }
    }

    ctx.restore();
  }

  private drawSpineFrames(now: number): void {
    if (this.spineSlots.length === 0) return;

    const t = this.reducedMotion ? 0 : now * 0.001;

    for (const slot of this.spineSlots) {
      if (slot.faceW < 4 || slot.sideW < 4) {
        this.resizeSpines();
      }
      const { seed, phaseOffset } = slot.binding;

      this.drawProceduralSpineFace(
        slot.faceCtx,
        slot.faceW,
        slot.faceH,
        slot.dpr,
        seed,
        phaseOffset,
        t
      );

      this.drawProceduralSpineSide(
        slot.sideCtx,
        slot.sideW,
        slot.sideH,
        slot.dpr,
        seed,
        phaseOffset + 0.4,
        t
      );
    }
  }
}
