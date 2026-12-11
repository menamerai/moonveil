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
  r: Uint8Array;
  g: Uint8Array;
  b: Uint8Array;
  spineBg: string;
  spineEdge: string;
}

export interface SpineCanvasBinding {
  book: AsciiBookInput;
  faceCanvas: HTMLCanvasElement;
  sideCanvas: HTMLCanvasElement;
  side: "left" | "right";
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
const SPINE_FACE_COLS = 11;
const SPINE_SIDE_COLS = 4;
const SPINE_ROWS = 48;
const RAMP = " .,:;-~=+*#%@";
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
  const rArr = new Uint8Array(total);
  const gArr = new Uint8Array(total);
  const bArr = new Uint8Array(total);

  let tintR = 0;
  let tintG = 0;
  let tintB = 0;
  let tintWeight = 0;

  for (let i = 0; i < total; i++) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    rArr[i] = r;
    gArr[i] = g;
    bArr[i] = b;

    const l = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    rawLum[i] = l;

    // Weight chromatic midtones to extract a subtle binding color for the spine
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
    const w = 0.25 + sat * 1.4;
    tintR += r * w;
    tintG += g * w;
    tintB += b * w;
    tintWeight += w;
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

  // Blend extracted cover hue gently into the site's dark obsidian base (#15120e)
  const avgR = tintWeight > 0 ? tintR / tintWeight : 36;
  const avgG = tintWeight > 0 ? tintG / tintWeight : 32;
  const avgB = tintWeight > 0 ? tintB / tintWeight : 26;

  const baseR = 17;
  const baseG = 15;
  const baseB = 12;
  const mix = 0.12;

  const sr = Math.round(clamp(baseR * (1 - mix) + avgR * mix, 13, 38));
  const sg = Math.round(clamp(baseG * (1 - mix) + avgG * mix, 11, 35));
  const sb = Math.round(clamp(baseB * (1 - mix) + avgB * mix, 9, 32));

  const er = Math.round(clamp(sr * 0.72, 9, 28));
  const eg = Math.round(clamp(sg * 0.72, 8, 26));
  const eb = Math.round(clamp(sb * 0.72, 7, 24));

  return {
    cols: COLS,
    rows: ROWS,
    lum: sharpLum,
    r: rArr,
    g: gArr,
    b: bArr,
    spineBg: `rgb(${sr}, ${sg}, ${sb})`,
    spineEdge: `rgb(${er}, ${eg}, ${eb})`,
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
  const alpha = clamp((0.16 + val * 0.84) * alphaScale + highlightBoost, 0.1, 1);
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
  private onSpineTone?: (bookId: string, bg: string, edge: string) => void;

  constructor(
    canvas: HTMLCanvasElement,
    options?: { onSpineTone?: (bookId: string, bg: string, edge: string) => void }
  ) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    this.ctx = ctx;
    this.onSpineTone = options?.onSpineTone;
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

    for (const slot of this.spineSlots) {
      const book = slot.binding.book;
      const cached = sampleCache.get(book.id);
      if (cached) {
        if (this.onSpineTone) {
          this.onSpineTone(book.id, cached.spineBg, cached.spineEdge);
        }
      } else {
        preloadCoverSample(book).then((sampled) => {
          if (!sampled) return;
          if (this.onSpineTone) {
            this.onSpineTone(book.id, sampled.spineBg, sampled.spineEdge);
          }
          this.drawAll(performance.now());
        });
      }
    }

    this.drawAll(performance.now());
    this.ensureLoop();
  }

  public setBook(book: AsciiBookInput, neighbors: AsciiBookInput[] = []): void {
    this.currentBook = book;
    this.decodeStart = performance.now();

    const cached = sampleCache.get(book.id) ?? null;
    this.currentSample = cached;
    if (cached && this.onSpineTone) {
      this.onSpineTone(book.id, cached.spineBg, cached.spineEdge);
    }

    if (!cached) {
      preloadCoverSample(book).then((sampled) => {
        if (!sampled) return;
        if (this.onSpineTone) {
          this.onSpineTone(book.id, sampled.spineBg, sampled.spineEdge);
        }
        if (this.currentBook?.id === book.id) {
          this.currentSample = sampled;
          this.decodeStart = performance.now();
          this.drawAll(performance.now());
          this.ensureLoop();
        }
      });
    }

    for (const neighbor of neighbors) {
      preloadCoverSample(neighbor).then((sampled) => {
        if (sampled && this.onSpineTone) {
          this.onSpineTone(neighbor.id, sampled.spineBg, sampled.spineEdge);
        }
      });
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

  private drawSpineSlice(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    dpr: number,
    sample: SampledCover | null,
    gridCols: number,
    srcStartCol: number,
    srcEndCol: number,
    t: number,
    phaseOffset: number,
    alphaScale: number
  ): void {
    if (w < 4 || h < 10) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const padX = gridCols <= 4 ? 1 : 3;
    const padY = 6;
    const innerW = Math.max(w - padX * 2, 2);
    const innerH = Math.max(h - padY * 2, 10);
    const cellW = innerW / gridCols;
    const cellH = innerH / SPINE_ROWS;
    const fontSize = Math.max(5.5, Math.min(cellH * 0.96, cellW * 1.65));

    ctx.font = `500 ${fontSize}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    if (!sample) {
      // Subtle animated stipple while cover image loads
      for (let y = 0; y < SPINE_ROWS; y += 2) {
        const py = padY + (y + 0.5) * cellH;
        for (let x = 0; x < gridCols; x += 2) {
          const wave = Math.sin(x * 0.5 + y * 0.25 + t * 1.4 + phaseOffset);
          if (wave > 0.2) {
            ctx.fillStyle = `rgba(221, 211, 188, ${(0.08 + wave * 0.12).toFixed(2)})`;
            ctx.fillText(wave > 0.7 ? ":" : ".", padX + (x + 0.5) * cellW, py);
          }
        }
      }
      ctx.restore();
      return;
    }

    const rampMax = RAMP.length - 1;
    const srcSpan = Math.max(srcEndCol - srcStartCol, 1);

    for (let y = 0; y < SPINE_ROWS; y++) {
      const py = padY + (y + 0.5) * cellH;
      const srcY = Math.min(sample.rows - 1, Math.floor((y / SPINE_ROWS) * sample.rows));

      for (let x = 0; x < gridCols; x++) {
        const px = padX + (x + 0.5) * cellW;
        const srcX = Math.min(
          sample.cols - 1,
          srcStartCol + Math.floor(((x + 0.5) / gridCols) * srcSpan)
        );
        const idx = srcY * sample.cols + srcX;
        const base = sample.lum[idx];

        let val = base;
        if (!this.reducedMotion && base > 0.08) {
          const wave =
            Math.sin(srcX * 0.22 + t * 1.05 + phaseOffset) *
              Math.cos(srcY * 0.16 - t * 0.72 + phaseOffset * 0.5) +
            0.35 * Math.sin((srcX + srcY) * 0.12 - t * 0.5);
          val = clamp(base + wave * 0.055, 0, 1);
        }

        const charIndex = Math.round(val * rampMax);
        if (charIndex <= 0) continue;

        ctx.fillStyle = computeGlyphColor(val, alphaScale);
        ctx.fillText(RAMP[charIndex], px, py);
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
      const sample = sampleCache.get(slot.binding.book.id) ?? null;
      const { side, phaseOffset } = slot.binding;

      // Spine face displays center artwork of the cover; angled 3D side wraps the adjacent cover edge
      this.drawSpineSlice(
        slot.faceCtx,
        slot.faceW,
        slot.faceH,
        slot.dpr,
        sample,
        SPINE_FACE_COLS,
        12,
        36,
        t,
        phaseOffset,
        0.72
      );

      this.drawSpineSlice(
        slot.sideCtx,
        slot.sideW,
        slot.sideH,
        slot.dpr,
        sample,
        SPINE_SIDE_COLS,
        side === "left" ? 36 : 2,
        side === "left" ? 47 : 13,
        t,
        phaseOffset + 0.35,
        0.82
      );
    }
  }
}
