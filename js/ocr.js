
// ==================================================
// PADDLEOCR.JS — ELECTRICITY BILL OCR
// PP-OCRv6 Tiny / English
//
// Browser-side inference.
// Bill images are not uploaded to an OCR server.
//
// Public interface:
// scanElectricityBill(file, onProgress)
//
// Initial OCR: 3 preprocessing variants.
// Targeted OCR: up to 5 additional field checks.
// ==================================================

// ==================================================
// CONFIGURATION
// ==================================================

const CONFIG = {
  maxWidth: 2200,
  minWidth: 1600,

  contrast: 1.3,
  adaptiveRadius: 15,
  adaptiveOffset: 12,

  variants: ['original', 'enhanced', 'adaptive'],

  confidenceThreshold: 60,
  agreementTolerance: 0.02,

  maxTargetedFields: 5,

  minimumVariantSupport: 2,
  tieScoreMargin: 12
};

// Separate cached engines: GPU is always attempted first; CPU/WASM is the
// fallback. A failed WebGPU instance is disposed before CPU initialization.
const paddleOCREngines = { webgpu: null, wasm: null };
const paddleOCRPromises = { webgpu: null, wasm: null };
let activeOCRBackend = null;

// ==================================================
// FIELD DEFINITIONS
// ==================================================

const FIELD_LABELS = {
  fc: ['FC', 'FIXEDCHARGE'],
  ec: ['EC', 'ENERGYCHARGE'],
  fac: ['FAC'],
  tax: ['TAX'],
  others: ['OTHERS', 'OTHER'],
  total: ['TOTAL'],
  paymentAfterBill: ['PAYMENTAFTERBILL'],
  lastPay: ['LASTPAYAMT'],
  units: ['CONSUMPTION'],
  finalRead: ['FINALREAD'],
  initialRead: ['INITREAD', 'INITIALREAD'],
  meterConstant: ['METERCONST'],
  lessedCons: ['LESSEDCONS'],
  netCons: ['NETCONS'],
  assdCons: ['ASSDCONS'],
  arrears: ['ARREARS', 'ARRARS'],
  adjAmt: ['ADJAMT'],
  balance: ['BALANCE'],
  totalToBePaid: ['TOTALTOBEPAID'],
  sLoad: ['SLOAD']
};

const FINANCIAL_FIELDS = [
  'fc',
  'ec',
  'fac',
  'tax',
  'others'
];

const ALL_FIELDS = [
  ...FINANCIAL_FIELDS,

  'total',
  'paymentAfterBill',
  'lastPay',
  'units',
  'finalRead',
  'initialRead',
  'meterConstant',
  'lessedCons',
  'netCons',
  'assdCons',
  'arrears',
  'adjAmt',
  'balance',
  'totalToBePaid',
  'sLoad'
];

// ==================================================
// GENERAL HELPERS
// ==================================================

function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function isAvailable(value) {
  return value !== null &&
    value !== undefined &&
    Number.isFinite(value);
}

function getTime() {
  return typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
}

function normalizeLabel(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/0/g, 'O')
    .replace(/1/g, 'I');
}

function getOCRConfidence(item) {
  if (!item) return null;

  if (isAvailable(item.ocrConfidence)) {
    return item.ocrConfidence;
  }

  // Legacy compatibility.
  return item.tesseractConfidence ?? null;
}

function getOCRText(data) {
  return (data.items || [])
    .map(item => String(item.text || '').trim())
    .filter(Boolean)
    .join('\n');
}

// ==================================================
// PADDLEOCR INITIALIZATION
// ==================================================

function withInitializationTimeout(promise, timeoutMs, message) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

async function createPaddleOCREngine(backend) {
  const module = await import(
    'https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm'
  );

  if (!module.PaddleOCR) {
    throw new Error('PaddleOCR module could not be initialized.');
  }

  // Match V6's proven automatic provider selection for the primary engine.
  // Do not force WebGPU: ONNX Runtime can select the supported provider and
  // avoid the aggressive allocations seen with a forced WebGPU session.
  const options = {
    textDetectionModelName: 'PP-OCRv6_tiny_det',
    textRecognitionModelName: 'PP-OCRv6_tiny_rec',
    ortOptions: backend === 'webgpu'
      ? { backend: 'auto' }
      : {
          backend: 'wasm',
          wasmPaths: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.24.3/dist/',
          numThreads: 1,
          simd: true
        }
  };

  // Keep the GPU/auto attempt on the main thread. PaddleOCR.js worker mode
  // forces the WASM worker path and therefore is not used for GPU selection.
  if (backend === 'wasm' && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
    try {
      return await withInitializationTimeout(
        module.PaddleOCR.create({ ...options, worker: true }),
        15000,
        'OCR CPU/WASM worker initialization timed out.'
      );
    } catch (workerError) {
      console.warn('PaddleOCR WASM worker initialization failed; trying main-thread mode.', workerError);
    }
  }

  return withInitializationTimeout(
    module.PaddleOCR.create(options),
    backend === 'webgpu' ? 45000 : 45000,
    `OCR ${backend.toUpperCase()} model initialization timed out.`
  );
}

function detectOCRProvider(engine, runtime = null) {
  // Inspect reported values, not JSON property names. A field named `gpu`
  // or a device capability flag must not be mistaken for the provider used.
  const values = [];
  const collectValues = value => {
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value)) value.forEach(collectValues);
    else if (value && typeof value === 'object') Object.values(value).forEach(collectValues);
  };
  try { collectValues(engine?.getInitializationSummary?.()); }
  catch (error) { console.debug('Could not read OCR initialization summary.', error); }
  collectValues(runtime);
  const value = values.join(' ').toLowerCase();
  if (/webgpu|\bgpu\b/.test(value)) return 'webgpu';
  if (/wasm|\bcpu\b/.test(value)) return 'wasm';
  return 'auto';
}

async function loadPaddleOCR(backend = 'webgpu') {
  if (!paddleOCRPromises[backend]) {
    paddleOCRPromises[backend] = createPaddleOCREngine(backend)
      .then(engine => {
        paddleOCREngines[backend] = engine;
        activeOCRBackend = backend;
        return engine;
      })
      .catch(error => {
        paddleOCRPromises[backend] = null;
        paddleOCREngines[backend] = null;
        throw error;
      });
  }
  return paddleOCRPromises[backend];
}

async function disposePaddleOCREngine(backend) {
  const engine = paddleOCREngines[backend];
  paddleOCREngines[backend] = null;
  paddleOCRPromises[backend] = null;
  if (activeOCRBackend === backend) activeOCRBackend = null;
  if (engine && typeof engine.dispose === 'function') {
    try { await engine.dispose(); }
    catch (error) { console.warn(`Could not dispose ${backend} OCR engine cleanly.`, error); }
  }
}

// Preload using V6's automatic provider selection. WebGPU is preferred by
// ONNX Runtime when available; otherwise the runtime can select WASM.
export async function warmupPaddleOCR(onStatus) {
  const notify = (backend, message, fallbackReason = null) => {
    if (typeof onStatus === 'function') onStatus({ backend, message, fallbackReason });
  };
  // Check for an actual adapter, not just the presence of navigator.gpu.
  // Some mobile browsers expose the API but cannot provide an adapter.
  let gpuAdapterAvailable = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.gpu && typeof navigator.gpu.requestAdapter === 'function') {
      const adapter = await navigator.gpu.requestAdapter();
      gpuAdapterAvailable = Boolean(adapter);
    }
  } catch (error) {
    console.debug('WebGPU adapter check was unavailable; using CPU/WASM.', error);
  }
  if (!gpuAdapterAvailable) {
    const reason = 'This browser/device does not provide a usable WebGPU adapter. CPU/WASM is being used instead.';
    notify('wasm', 'CPU/WASM fallback selected.', reason);
    await loadPaddleOCR('wasm');
    return { backend: 'wasm', fallbackReason: reason };
  }
  try {
    notify('auto', 'Selecting GPU-first OCR provider · V6 automatic backend.');
    const engine = await loadPaddleOCR('webgpu');
    const actual = detectOCRProvider(engine);
    const backend = actual === 'auto' ? 'auto' : actual;
    notify(backend, backend === 'webgpu'
      ? 'GPU provider initialized · WebGPU.'
      : backend === 'wasm'
        ? 'Automatic provider selected CPU/WASM.'
        : 'GPU-first automatic provider initialized; confirming provider during inference.');
    return { backend, fallbackReason: null };
  } catch (gpuError) {
    const reason = gpuError?.message || 'GPU-first initialization failed.';
    console.warn('GPU-first OCR initialization failed; preparing CPU/WASM fallback.', gpuError);
    notify('wasm', 'GPU initialization failed · Switching to CPU/WASM.', reason);
    await loadPaddleOCR('wasm');
    return { backend: 'wasm', fallbackReason: reason };
  }
}

// ==================================================
// IMAGE PREPROCESSING
// ==================================================

async function preprocessImage(file) {
  const url = URL.createObjectURL(file);

  try {
    const image = await new Promise((resolve, reject) => {
      const img = new Image();

      img.onload = () => resolve(img);

      img.onerror = () =>
        reject(new Error('Unable to load bill image.'));

      img.src = url;
    });

    const width = Math.min(
      CONFIG.maxWidth,
      Math.max(CONFIG.minWidth, image.width * 1.5)
    );

    const scale = width / image.width;

    const canvas = document.createElement('canvas');

    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);

    const ctx = canvas.getContext('2d', {
      willReadFrequently: true
    });

    if (!ctx) {
      throw new Error('Canvas initialization failed.');
    }

    ctx.fillStyle = '#ffffff';

    ctx.fillRect(
      0,
      0,
      canvas.width,
      canvas.height
    );

    ctx.drawImage(
      image,
      0,
      0,
      canvas.width,
      canvas.height
    );

    const original = canvas;

    const source = ctx.getImageData(
      0,
      0,
      canvas.width,
      canvas.height
    );

    const pixels = source.data;

    const pixelCount =
      canvas.width * canvas.height;

    const gray = new Uint8Array(pixelCount);

    // ----------------------------------------------
    // Grayscale conversion
    // ----------------------------------------------

    for (
      let i = 0, p = 0;
      i < pixels.length;
      i += 4, p++
    ) {
      gray[p] = Math.round(
        0.299 * pixels[i] +
        0.587 * pixels[i + 1] +
        0.114 * pixels[i + 2]
      );
    }

    // ----------------------------------------------
    // Contrast enhancement
    // ----------------------------------------------

    const enhancedCanvas = document.createElement('canvas');

    enhancedCanvas.width = canvas.width;
    enhancedCanvas.height = canvas.height;

    const enhancedCtx = enhancedCanvas.getContext('2d');

    if (!enhancedCtx) {
      throw new Error(
        'Enhanced image canvas initialization failed.'
      );
    }

    const enhanced = enhancedCtx.createImageData(
      canvas.width,
      canvas.height
    );

    for (let p = 0; p < pixelCount; p++) {
      const value = Math.max(
        0,
        Math.min(
          255,
          gray[p] * CONFIG.contrast +
          128 * (1 - CONFIG.contrast)
        )
      );

      const i = p * 4;

      enhanced.data[i] = value;
      enhanced.data[i + 1] = value;
      enhanced.data[i + 2] = value;
      enhanced.data[i + 3] = 255;
    }

    enhancedCtx.putImageData(enhanced, 0, 0);

    // ----------------------------------------------
    // Adaptive threshold
    // Integral image for local mean calculation.
    // ----------------------------------------------

    const w = canvas.width;
    const h = canvas.height;

    const integral = new Float64Array(
      (w + 1) * (h + 1)
    );

    for (let y = 1; y <= h; y++) {
      let rowSum = 0;

      for (let x = 1; x <= w; x++) {
        rowSum += gray[(y - 1) * w + (x - 1)];

        integral[y * (w + 1) + x] =
          integral[(y - 1) * (w + 1) + x] +
          rowSum;
      }
    }

    const adaptiveCanvas = document.createElement('canvas');

    adaptiveCanvas.width = w;
    adaptiveCanvas.height = h;

    const adaptiveCtx = adaptiveCanvas.getContext('2d');

    if (!adaptiveCtx) {
      throw new Error(
        'Adaptive image canvas initialization failed.'
      );
    }

    const adaptive = adaptiveCtx.createImageData(w, h);

    const radius = CONFIG.adaptiveRadius;

    for (let y = 0; y < h; y++) {
      const y1 = Math.max(0, y - radius);
      const y2 = Math.min(h, y + radius + 1);

      for (let x = 0; x < w; x++) {
        const x1 = Math.max(0, x - radius);
        const x2 = Math.min(w, x + radius + 1);

        const a = integral[y1 * (w + 1) + x1];
        const b = integral[y1 * (w + 1) + x2];
        const c = integral[y2 * (w + 1) + x1];
        const d = integral[y2 * (w + 1) + x2];

        const sum = d - b - c + a;

        const mean =
          sum / ((x2 - x1) * (y2 - y1));

        const value =
          gray[y * w + x] <
          mean - CONFIG.adaptiveOffset
            ? 0
            : 255;

        const i = (y * w + x) * 4;

        adaptive.data[i] = value;
        adaptive.data[i + 1] = value;
        adaptive.data[i + 2] = value;
        adaptive.data[i + 3] = 255;
      }
    }

    adaptiveCtx.putImageData(adaptive, 0, 0);

    return [
      original,
      enhancedCanvas,
      adaptiveCanvas
    ];

  } finally {
    URL.revokeObjectURL(url);
  }
}

// ==================================================
// PADDLEOCR OUTPUT RECONSTRUCTION
// ==================================================

/*
 * PaddleOCR returns detected text lines.
 *
 * Word positions are estimated from character positions
 * within each detected line. These are not genuine
 * word-level detection boxes.
 */

function reconstructRows(data) {
  const items = (data.items || [])
    .filter(item =>
      item.text &&
      Array.isArray(item.poly) &&
      item.poly.length >= 4
    );

  const words = [];

  for (const item of items) {
    const points = item.poly.map(point => ({
      x: Number(
        Array.isArray(point) ? point[0] : point.x
      ),

      y: Number(
        Array.isArray(point) ? point[1] : point.y
      )
    }));

    if (points.some(point =>
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y)
    )) {
      continue;
    }

    const x0 = Math.min(...points.map(p => p.x));
    const x1 = Math.max(...points.map(p => p.x));

    const y0 = Math.min(...points.map(p => p.y));
    const y1 = Math.max(...points.map(p => p.y));

    const text = String(item.text).trim();

    if (!text) continue;

    const width = x1 - x0;

    if (width <= 0) continue;

    const confidence = Math.max(
      0,
      Math.min(100, Number(item.score) * 100)
    );

    const tokenRegex = /\S+/g;

    let match;

    while ((match = tokenRegex.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;

      const startRatio = start / text.length;
      const endRatio = end / text.length;

      words.push({
        text: match[0],

        x0: x0 + width * startRatio,
        x1: x0 + width * endRatio,

        y0,
        y1,

        cy: (y0 + y1) / 2,

        confidence
      });
    }
  }

  words.sort((a, b) =>
    a.cy - b.cy || a.x0 - b.x0
  );

  const rows = [];

  for (const word of words) {
    const wordHeight = word.y1 - word.y0;

    let row = rows.find(existing =>
      Math.abs(existing.cy - word.cy) <=
      Math.max(
        8,
        Math.min(existing.height, wordHeight) / 2
      )
    );

    if (!row) {
      row = {
        cy: word.cy,
        height: wordHeight,
        words: []
      };

      rows.push(row);
    }

    row.words.push(word);

    row.cy = row.words.reduce(
      (sum, item) => sum + item.cy,
      0
    ) / row.words.length;
  }

  return rows.map(row => {
    row.words.sort((a, b) => a.x0 - b.x0);

    return {
      text: row.words.map(word => word.text).join(' '),

      words: row.words,

      y: row.cy,

      height: row.height
    };
  });
}

// ==================================================
// NUMBER PARSING
// ==================================================

function parseNumber(text) {
  if (!text) return null;

  const cleaned = String(text)
    .replace(/[₹]/g, '')
    .replace(/[−–—]/g, '-')
    .replace(/\s/g, '')
    .replace(/,/g, '')
    .replace(/[Oo]/g, '0')
    .replace(/[Ss]/g, '5');

  if (!/^[+-]?\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    return null;
  }

  const number = Number(cleaned);

  return Number.isFinite(number) ? number : null;
}

function looksNumeric(text) {
  const value = String(text || '').trim();

  return (
    /\d/.test(value) ||
    /^[OoSs][OoSs\d.,+-]*$/.test(value)
  );
}

function extractFirstNumber(text) {
  const match = String(text || '').match(
    /[-−–—+]?\s*\d[\d,OoSs]*(?:\s*\.\s*[\dOoSs]{1,2})?/
  );

  return match
    ? parseNumber(match[0])
    : null;
}

function getNumericWordConfidence(words) {
  const numericWords = words.filter(word =>
    looksNumeric(word.text)
  );

  if (!numericWords.length) return 0;

  return numericWords.reduce(
    (sum, word) => sum + word.confidence,
    0
  ) / numericWords.length;
}

function extractNumericGroup(words, startIndex) {
  for (let i = startIndex; i < words.length; i++) {
    const first = words[i];

    if (!looksNumeric(first.text)) continue;

    const firstText = first.text.trim();

    let selected = [first];
    let combined = firstText;

    for (
      let j = i + 1;
      j < Math.min(words.length, i + 4);
      j++
    ) {
      const next = words[j];

      const previous = selected[selected.length - 1];

      const gap = next.x0 - previous.x1;

      if (gap > 18) break;

      const nextText = next.text.trim();

      if (/^[.,]\d{1,2}$/.test(nextText)) {
        const candidate = combined + nextText;

        const normalized = candidate.replace(/,/g, '');

        if (/^[-+]?\d+\.\d{1,2}$/.test(normalized)) {
          selected.push(next);

          const value = Number(normalized);

          if (Number.isFinite(value)) {
            return {
              value,
              words: selected
            };
          }
        }

        break;
      }

      if (
        /^[.,]$/.test(nextText) &&
        j + 1 < words.length
      ) {
        const decimalDigits = words[j + 1];

        const decimalGap =
          decimalDigits.x0 - next.x1;

        if (
          decimalGap <= 18 &&
          /^\d{1,2}$/.test(decimalDigits.text.trim())
        ) {
          const candidate =
            combined + '.' + decimalDigits.text.trim();

          const normalized = candidate.replace(/,/g, '');

          if (/^[-+]?\d+\.\d{1,2}$/.test(normalized)) {
            selected.push(next, decimalDigits);

            const value = Number(normalized);

            if (Number.isFinite(value)) {
              return {
                value,
                words: selected
              };
            }
          }
        }

        break;
      }

      break;
    }

    const value = extractFirstNumber(firstText);

    if (value !== null) {
      return {
        value,
        words: [first]
      };
    }
  }

  return null;
}

// ==================================================
// LABEL DETECTION
// ==================================================

const LABEL_MAP = Object.entries(FIELD_LABELS).flatMap(
  ([field, labels]) =>
    labels.map(label => ({
      label: normalizeLabel(label),
      field
    }))
);

const LABEL_MAX_LENGTH = Math.max(
  ...LABEL_MAP.map(item => item.label.length)
);

function detectLabelAt(words, index) {
  let combined = '';
  let bestMatch = null;

  for (
    let length = 1;
    length <= 5 && index + length <= words.length;
    length++
  ) {
    combined += normalizeLabel(
      words[index + length - 1].text
    );

    if (!combined) continue;

    if (combined.length > LABEL_MAX_LENGTH) break;

    const match = LABEL_MAP.find(
      item => item.label === combined
    );

    if (match) {
      bestMatch = {
        field: match.field,
        length
      };
    }
  }

  return bestMatch;
}

// ==================================================
// SPATIAL KEY-VALUE RECONSTRUCTION
// ==================================================



function reconstructKeyValues(rows) {
  const values = {};

  // Existing horizontal label-value extraction.
  for (const row of rows) {
    const words = row.words;

    for (let i = 0; i < words.length; i++) {
      const detected = detectLabelAt(words, i);

      if (!detected) continue;

      const field = detected.field;

      const labelWords = words.slice(
        i,
        i + detected.length
      );

      const valueStart = i + detected.length;

      let valueEnd = words.length;

      for (let j = valueStart; j < words.length; j++) {
        if (detectLabelAt(words, j)) {
          valueEnd = j;
          break;
        }
      }

      const following = words.slice(
        valueStart,
        valueEnd
      );

      if (!following.length) {
        i += detected.length - 1;
        continue;
      }

      const numeric = extractNumericGroup(
        following,
        0
      );

      if (!numeric) {
        i += detected.length - 1;
        continue;
      }

      const labelConfidence =
        labelWords.reduce(
          (sum, word) => sum + word.confidence,
          0
        ) / labelWords.length;

      const numericConfidence =
        getNumericWordConfidence(numeric.words);

      const candidate = {
        value: numeric.value,

        x: labelWords[0].x0,
        y: row.y,

        ocrConfidence: numericConfidence,

        labelConfidence,

        source: 'spatial_match'
      };

      if (!values[field]) {
        values[field] = [];
      }

      values[field].push(candidate);

      i += detected.length - 1;
    }
  }

  // Vertical column mapping for Lessed Cons and Net Cons.
  // Their values appear directly below their respective headers.
  for (let rowIndex = 0; rowIndex < rows.length - 1; rowIndex++) {
    const headerRow = rows[rowIndex];
    const headerWords = headerRow.words || [];

    const fieldHeaders = new Map();

    for (let i = 0; i < headerWords.length; i++) {
      const detected = detectLabelAt(headerWords, i);

      if (!detected) continue;

      if (
        detected.field === 'lessedCons' ||
        detected.field === 'netCons'
      ) {
        const labelWords = headerWords.slice(
          i,
          i + detected.length
        );

        fieldHeaders.set(detected.field, {
          confidence:
            labelWords.reduce(
              (sum, word) => sum + word.confidence,
              0
            ) / labelWords.length
        });
      }

      i += detected.length - 1;
    }

    // Both headers must be detected.
    if (
      !fieldHeaders.has('lessedCons') ||
      !fieldHeaders.has('netCons')
    ) {
      continue;
    }

    const valueRow = rows[rowIndex + 1];
    const valueWords = valueRow.words || [];

    const numericGroups = [];

    for (let i = 0; i < valueWords.length; i++) {
      const numeric = extractNumericGroup(valueWords, i);

      if (!numeric) continue;

      numericGroups.push(numeric);

      i += Math.max(0, numeric.words.length - 1);
    }

    // Only map when exactly two numeric values are found.
    if (numericGroups.length !== 2) continue;

    const mappings = [
      ['lessedCons', numericGroups[0]],
      ['netCons', numericGroups[1]]
    ];

    for (const [field, numeric] of mappings) {
      // Preserve existing horizontal extraction.
      if (values[field]?.length) continue;

      const candidate = {
        value: numeric.value,

        x: numeric.words[0]?.x0 ?? 0,
        y: valueRow.y,

        ocrConfidence: getNumericWordConfidence(
          numeric.words
        ),

        labelConfidence: fieldHeaders.get(field).confidence,

        source: 'vertical_column_order'
      };

      if (!values[field]) {
        values[field] = [];
      }

      values[field].push(candidate);
    }
  }

  return values;
}

// ==================================================
// TEXT-BASED FALLBACK
// ==================================================

function extractFromText(text, field) {
  const lines = String(text || '').split(/\r?\n/);

  const patterns = {
    fc: /\bF\s*\.?\s*C\b/i,
    ec: /\bE\s*\.?\s*C\b/i,
    fac: /\bF\s*\.?\s*A\s*\.?\s*C\b/i,
    tax: /\bT\s*A\s*X\b/i,
    others: /\bOTHERS?\b/i,
    total: /\bT[O0]T[A4]L\b/i,
    paymentAfterBill: /PAYMENT\s*AFTER\s*BILL/i,
    lastPay: /LAST\s*PAY\s*AMT/i,
    units: /CONSUM[A-Z]*/i,
    finalRead: /FINAL\s*READ/i,
    initialRead: /INIT(?:IAL)?\s*READ/i,
    meterConstant: /METER\s*CONST/i,
    lessedCons: /LESSED\s*CONS/i,
    netCons: /NET\s*CONS/i,
    assdCons: /ASSD\s*CONS/i,
    arrears: /ARR?E?ARS/i,
    adjAmt: /ADJ\s*AMT/i,
    balance: /\bBALANCE\b/i,
    totalToBePaid: /TOTAL\s*TO\s*BE\s*PAID/i,
    sLoad: /S\s*LOAD/i
  };

  const pattern = patterns[field];

  if (!pattern) return null;

  for (const line of lines) {
    const match = pattern.exec(line);

    if (!match) continue;

    const remaining = line.slice(
      match.index + match[0].length
    );

    if (
      field === 'total' &&
      /^\s*TO\s*BE\s*PAID/i.test(remaining)
    ) {
      continue;
    }

    const value = extractFirstNumber(remaining);

    if (value !== null) {
      return value;
    }
  }

  return null;
}

// ==================================================
// FIELD EXTRACTION
// ==================================================

function parseElectricityBillText(text, rows) {
  const spatial = reconstructKeyValues(rows);

  const parsed = {};
  const evidence = {};

  for (const field of ALL_FIELDS) {
    const candidates = spatial[field] || [];

    const candidate = [...candidates].sort((a, b) =>
      (
        b.ocrConfidence * 0.7 +
        b.labelConfidence * 0.3
      ) - (
        a.ocrConfidence * 0.7 +
        a.labelConfidence * 0.3
      )
    )[0] || null;

    const textValue = extractFromText(text, field);

    const value = candidate
      ? candidate.value
      : textValue;

    parsed[field] = value;

    evidence[field] = {
      value,

      source: candidate
        ? 'spatial_match'
        : value !== null
          ? 'text_match'
          : 'missing',

      ocrConfidence:
        candidate?.ocrConfidence ?? null,

      tesseractConfidence:
        candidate?.ocrConfidence ?? null,

      labelConfidence:
        candidate?.labelConfidence ?? null,

      x: candidate?.x ?? null,
      y: candidate?.y ?? null
    };
  }

  return {
    parsed,
    evidence,
    spatial
  };
}

// ==================================================
// CANDIDATE GROUPING
// ==================================================

function groupCandidates(results, field) {
  const groups = [];

  const initialResults = results.filter(
    result => !result.targetField
  );

  const targetedResults = results.filter(
    result => result.targetField === field
  );

  function findGroup(value) {
    return groups.find(group =>
      Math.abs(group.value - value) <=
      CONFIG.agreementTolerance
    );
  }

  function createGroup(value) {
    const group = {
      value,

      passVotes: 0,
      targetedVotes: 0,

      confidenceSum: 0,
      confidenceCount: 0,

      labelConfidenceSum: 0,
      labelConfidenceCount: 0,

      targetedConfidenceSum: 0,
      targetedConfidenceCount: 0,

      passes: [],
      variants: new Set(),
      targetedPasses: [],

      averageConfidence: 0,
      averageLabelConfidence: 0,
      averageTargetedConfidence: 0,

      score: 0
    };

    groups.push(group);

    return group;
  }

  for (const result of initialResults) {
    const value = result.parsed[field];

    if (!isAvailable(value)) continue;

    let group = findGroup(value);

    if (!group) {
      group = createGroup(value);
    }

    const item = result.evidence[field] || {};

    group.passVotes++;

    group.passes.push(result.pass);

    group.variants.add(result.variant);

    const confidence = getOCRConfidence(item);

    if (isAvailable(confidence)) {
      group.confidenceSum += confidence;
      group.confidenceCount++;
    }

    if (isAvailable(item.labelConfidence)) {
      group.labelConfidenceSum += item.labelConfidence;
      group.labelConfidenceCount++;
    }
  }

  for (const result of targetedResults) {
    const value = result.parsed[field];

    if (!isAvailable(value)) continue;

    let group = findGroup(value);

    if (!group) {
      group = createGroup(value);
    }

    group.targetedVotes++;

    group.targetedPasses.push(result.pass);

    const item = result.evidence[field] || {};

    const confidence = getOCRConfidence(item);

    if (isAvailable(confidence)) {
      group.targetedConfidenceSum += confidence;
      group.targetedConfidenceCount++;
    }
  }

  for (const group of groups) {
    group.variantSupport = group.variants.size;

    group.averageConfidence =
      group.confidenceCount > 0
        ? group.confidenceSum / group.confidenceCount
        : 0;

    group.averageLabelConfidence =
      group.labelConfidenceCount > 0
        ? group.labelConfidenceSum /
          group.labelConfidenceCount
        : 0;

    group.averageTargetedConfidence =
      group.targetedConfidenceCount > 0
        ? group.targetedConfidenceSum /
          group.targetedConfidenceCount
        : 0;

    group.score =
      group.variantSupport * 100 +
      group.passVotes * 12 +
      group.targetedVotes * 10 +
      group.averageConfidence * 0.1 +
      group.averageLabelConfidence * 0.05;
  }

  return groups.sort(
    (a, b) => b.score - a.score
  );
}

// ==================================================
// CONSENSUS SELECTION
// ==================================================

function selectConsensus(results) {
  const output = {};
  const evidence = {};

  const initialResults = results.filter(
    result => !result.targetField
  );

  const totalPasses = initialResults.length;

  const totalVariants = new Set(
    initialResults.map(result => result.variant)
  ).size;

  for (const field of ALL_FIELDS) {
    const candidates = groupCandidates(results, field);

    const availablePasses = initialResults.filter(
      result => isAvailable(result.parsed[field])
    );

    const detectedPassCount = availablePasses.length;

    const passCoverage = Math.round(
      detectedPassCount /
      Math.max(1, totalPasses) * 100
    );

    const variantCoverage = new Set(
      availablePasses.map(result => result.variant)
    ).size;

    const variantCoveragePercent = Math.round(
      variantCoverage /
      Math.max(1, totalVariants) * 100
    );

    const best = candidates[0];

    if (!best) {
      output[field] = null;

      evidence[field] = {
        source: 'missing',

        agreement: 0,
        passAgreement: 0,
        detectedAgreement: 0,

        coverage: passCoverage,
        passCoverage,

        detectedPasses: detectedPassCount,
        matchingPasses: 0,

        variantSupport: 0,
        totalVariants,

        variantCoverage: variantCoveragePercent,
        variantAgreement: 0,

        targetedVotes: 0,
        targetedPasses: [],

        ocrConfidence: null,
        tesseractConfidence: null,

        labelConfidence: null,

        targetedOCRConfidence: null,
        targetedTesseractConfidence: null,

        passes: [],

        conflict: false,
        alternatives: []
      };

      continue;
    }

    const matchingPasses = best.passVotes;

    const passAgreement = Math.round(
      matchingPasses /
      Math.max(1, totalPasses) * 100
    );

    const detectedAgreement = Math.round(
      matchingPasses /
      Math.max(1, detectedPassCount) * 100
    );

    const variantSupport = best.variantSupport;

    const variantAgreement = Math.round(
      variantSupport /
      Math.max(1, totalVariants) * 100
    );

    const second = candidates[1];

    const closeCompetition = Boolean(
      second &&
      Math.abs(best.score - second.score) <=
      CONFIG.tieScoreMargin
    );

    const insufficientVariantSupport =
      variantSupport < CONFIG.minimumVariantSupport;

    const conflict = Boolean(
      closeCompetition ||
      insufficientVariantSupport
    );

    output[field] = best.value;

    const averageOCRConfidence = Math.round(
      best.averageConfidence
    );

    const averageTargetedOCRConfidence =
      best.targetedConfidenceCount > 0
        ? Math.round(best.averageTargetedConfidence)
        : null;

    evidence[field] = {
      source: variantSupport > 1
        ? 'consensus'
        : 'single_candidate',

      agreement: passAgreement,

      coverage: passCoverage,

      passAgreement,
      detectedAgreement,
      passCoverage,

      detectedPasses: detectedPassCount,
      matchingPasses,

      variantSupport,
      totalVariants,

      variantCoverage: variantCoveragePercent,
      variantAgreement,

      targetedVotes: best.targetedVotes,
      targetedPasses: best.targetedPasses,

      ocrConfidence: averageOCRConfidence,

      tesseractConfidence: averageOCRConfidence,

      labelConfidence: Math.round(
        best.averageLabelConfidence
      ),

      targetedOCRConfidence:
        averageTargetedOCRConfidence,

      targetedTesseractConfidence:
        averageTargetedOCRConfidence,

      passes: best.passes,

      conflict,

      alternatives: candidates.slice(1).map(item => ({
        value: item.value,

        votes: item.passVotes,
        passVotes: item.passVotes,

        variantSupport: item.variantSupport,

        targetedVotes: item.targetedVotes,

        passes: item.passes,

        targetedPasses: item.targetedPasses,

        averageConfidence: Math.round(
          item.averageConfidence
        ),

        averageTargetedConfidence: Math.round(
          item.averageTargetedConfidence
        ),

        score: Math.round(item.score)
      }))
    };
  }

  return {
    output,
    evidence
  };
}

// ==================================================
// IDENTIFY AMBIGUOUS FIELDS
// ==================================================

function getAmbiguousFields(consensus) {
  const candidates = [];

  for (const field of ALL_FIELDS) {
    const item = consensus.evidence[field];

    if (!item || item.source === 'missing') {
      continue;
    }

    const ambiguous =
      item.conflict ||
      item.passCoverage < 50 ||
      item.passAgreement < CONFIG.confidenceThreshold ||
      item.variantSupport < CONFIG.minimumVariantSupport;

    if (ambiguous) {
      candidates.push({
        field,

        priority:
          (item.conflict ? 100 : 0) +
          (100 - item.passAgreement) +
          (100 - item.passCoverage) +
          (
            item.variantSupport <
            CONFIG.minimumVariantSupport
              ? 50
              : 0
          )
      });
    }
  }

  return candidates
    .sort((a, b) => b.priority - a.priority)
    .slice(0, CONFIG.maxTargetedFields)
    .map(item => item.field);
}

// ==================================================
// TARGETED ROW CROPPING
// ==================================================

function findBestFieldRow(results, field) {
  let best = null;

  for (const result of results) {
    if (result.targetField) continue;

    const item = result.evidence[field];

    if (
      !item ||
      !Number.isFinite(item.y)
    ) {
      continue;
    }

    const confidence = getOCRConfidence(item);

    const score =
      (confidence ?? 0) * 0.7 +
      (item.labelConfidence ?? 0) * 0.3;

    if (!best || score > best.score) {
      best = {
        y: item.y,

        score,

        height: result.rows.find(row =>
          Math.abs(row.y - item.y) < 2
        )?.height || 25
      };
    }
  }

  return best;
}

async function createRowCrop(imageSource, rowInfo) {
  const padding = Math.max(
    45,
    rowInfo.height * 2.5
  );

  const top = Math.max(
    0,
    Math.floor(rowInfo.y - padding)
  );

  const bottom = Math.min(
    imageSource.height,
    Math.ceil(rowInfo.y + padding)
  );

  const cropHeight = bottom - top;

  if (cropHeight <= 0) return null;

  const canvas = document.createElement('canvas');

  canvas.width = imageSource.width;
  canvas.height = cropHeight;

  const ctx = canvas.getContext('2d');

  if (!ctx) return null;

  ctx.fillStyle = '#ffffff';

  ctx.fillRect(
    0,
    0,
    canvas.width,
    canvas.height
  );

  ctx.drawImage(
    imageSource,
    0,
    top,
    imageSource.width,
    cropHeight,
    0,
    0,
    imageSource.width,
    cropHeight
  );

  return canvas;
}

async function runTargetedOCR(
  ocr,
  field,
  results,
  images,
  nextPass
) {
  const rowInfo = findBestFieldRow(
    results,
    field
  );

  if (!rowInfo) return null;

  const crop = await createRowCrop(
    images[0],
    rowInfo
  );

  if (!crop) return null;

  const [data] = await ocr.predict(crop);

  if (!data) return null;

  const rows = reconstructRows(data);

  const text = getOCRText(data);

  const extracted = parseElectricityBillText(
    text,
    rows
  );

  const value = extracted.parsed[field];

  if (!isAvailable(value)) return null;

  return {
    pass: nextPass,

    variant: 'targeted_crop',

    targetField: field,

    text,

    parsed: extracted.parsed,

    evidence: extracted.evidence,

    rows,

    metrics: data.metrics || null
  };
}

// ==================================================
// MATHEMATICAL RECOVERY
// ==================================================

function recoverMissingValues(data, evidence) {
  const recovered = { ...data };

  const recovery = {};

  const available = field =>
    isAvailable(recovered[field]);

  const sumFinancial = () =>
    FINANCIAL_FIELDS.reduce(
      (sum, field) => sum + recovered[field],
      0
    );

  // ----------------------------------------------
  // Recover Others
  // ----------------------------------------------

  if (
    !available('others') &&
    available('total') &&
    ['fc', 'ec', 'fac', 'tax'].every(available)
  ) {
    recovered.others = roundMoney(
      recovered.total -
      recovered.fc -
      recovered.ec -
      recovered.fac -
      recovered.tax
    );

    recovery.others = 'calculated_from_total';
  }

  // ----------------------------------------------
  // Recover Total
  // ----------------------------------------------

  if (
    !available('total') &&
    FINANCIAL_FIELDS.every(available)
  ) {
    recovered.total = roundMoney(sumFinancial());

    recovery.total = 'calculated_from_components';
  }

  // ----------------------------------------------
  // Meter calculations
  // ----------------------------------------------

  if (
    available('meterConstant') &&
    recovered.meterConstant > 0
  ) {
    const constant = recovered.meterConstant;

    if (
      !available('units') &&
      available('finalRead') &&
      available('initialRead')
    ) {
      const difference =
        (
          recovered.finalRead -
          recovered.initialRead
        ) * constant;

      if (difference >= 0) {
        recovered.units = difference;

        recovery.units =
          'calculated_from_meter_readings';
      }
    }

    if (
      !available('finalRead') &&
      available('initialRead') &&
      available('units')
    ) {
      recovered.finalRead =
        recovered.initialRead +
        recovered.units / constant;

      recovery.finalRead =
        'calculated_from_initial_read';
    }

    if (
      !available('initialRead') &&
      available('finalRead') &&
      available('units')
    ) {
      recovered.initialRead =
        recovered.finalRead -
        recovered.units / constant;

      recovery.initialRead =
        'calculated_from_final_read';
    }
  }

  // Preserve the original OCR evidence while
  // explicitly marking mathematically recovered values.
  for (const field of Object.keys(recovery)) {
    evidence[field] = {
      ...evidence[field],

      source: 'calculated',

      recoveryMethod: recovery[field]
    };
  }

  return {
    data: recovered,
    recovery
  };
}

// ==================================================
// VALIDATION HELPERS
// ==================================================

function isCalculatedField(evidence, field) {
  return evidence?.[field]?.source === 'calculated';
}

function hasCalculatedDependency(evidence, fields) {
  return fields.some(field =>
    isCalculatedField(evidence, field)
  );
}

// ==================================================
// INDEPENDENT VALIDATION
// ==================================================

function validateFields(data, evidence) {
  const checks = {};

  function check(
    name,
    calculated,
    actual,
    tolerance = 0.02,
    calculatedDependency = false
  ) {
    if (
      !isAvailable(calculated) ||
      !isAvailable(actual)
    ) {
      checks[name] = {
        status: 'not_checkable',

        calculated,
        actual
      };

      return;
    }

    const difference = Math.abs(
      calculated - actual
    );

    // The equation balances, but at least one
    // participating value was calculated using
    // that same equation. This is not independent
    // verification.
    if (calculatedDependency) {
      checks[name] = {
        status: 'calculated_consistent',

        calculated,
        actual,

        difference: roundMoney(difference),

        independentlyVerified: false
      };

      return;
    }

    checks[name] = {
      status: difference <= tolerance
        ? 'passed'
        : 'failed',

      calculated,
      actual,

      difference: roundMoney(difference),

      independentlyVerified: true
    };
  }

  // ----------------------------------------------
  // Financial reconciliation
  // ----------------------------------------------

  if (
    FINANCIAL_FIELDS.every(field =>
      isAvailable(data[field])
    ) &&
    isAvailable(data.total)
  ) {
    const calculated = roundMoney(
      data.fc +
      data.ec +
      data.fac +
      data.tax +
      data.others
    );

    const financialDependencies = [
      ...FINANCIAL_FIELDS,
      'total'
    ];

    const circular = hasCalculatedDependency(
      evidence,
      financialDependencies
    );

    check(
      'financialTotal',
      calculated,
      data.total,
      CONFIG.agreementTolerance,
      circular
    );

    checks.financialTotal.suggestedTotal =
      calculated;

  } else {
    checks.financialTotal = {
      status: 'not_checkable',

      independentlyVerified: false
    };
  }

  // ----------------------------------------------
  // Meter consumption
  // ----------------------------------------------

  if (
    isAvailable(data.finalRead) &&
    isAvailable(data.initialRead) &&
    isAvailable(data.meterConstant) &&
    data.meterConstant > 0 &&
    isAvailable(data.units)
  ) {
    const calculated = roundMoney(
      (
        data.finalRead -
        data.initialRead
      ) * data.meterConstant
    );

    const meterDependencies = [
      'finalRead',
      'initialRead',
      'meterConstant',
      'units'
    ];

    const circular = hasCalculatedDependency(
      evidence,
      meterDependencies
    );

    check(
      'meterConsumption',
      calculated,
      data.units,
      0.01,
      circular
    );

  } else {
    checks.meterConsumption = {
      status: 'not_checkable',

      independentlyVerified: false
    };
  }

  // ----------------------------------------------
  // Informational checks
  // ----------------------------------------------

  checks.lessedConsumption = {
    status: 'informational',

    units: data.units,
    lessedCons: data.lessedCons
  };

  checks.paymentAfterBill = {
    status: 'informational',

    total: data.total,
    paymentAfterBill: data.paymentAfterBill
  };

  return checks;
}

// ==================================================
// FIELD STATUS AND CONFIDENCE
// ==================================================

function buildFieldResults(data, evidence, checks) {
  const fields = {};

  const validationForField = {
    ...Object.fromEntries(
      FINANCIAL_FIELDS.map(field => [
        field,
        ['financialTotal']
      ])
    ),

    total: ['financialTotal'],
    units: ['meterConsumption']
  };

  for (const field of ALL_FIELDS) {
    const item = evidence[field] || {};

    const relevantChecks = (
      validationForField[field] || []
    )
      .map(name => checks[name])
      .filter(Boolean);

    const failed = relevantChecks.some(
      check => check.status === 'failed'
    );

    const hasValue = isAvailable(data[field]);

    const passAgreement = item.passAgreement ??
      item.agreement ?? 0;

    const passCoverage = item.passCoverage ??
      item.coverage ?? 0;

    const source = item.source || 'missing';

    const ocrConfidence = getOCRConfidence(item);

    const targetedOCRConfidence =
      item.targetedOCRConfidence ??
      item.targetedTesseractConfidence ??
      null;

    let status = 'not_detected';

    if (!hasValue) {
      status = 'not_detected';

    } else if (failed) {
      status = 'incorrect';

    } else if (item.conflict) {
      status = 'needs_review';

    } else if (source === 'calculated') {
      status = 'calculated';

    } else if (
      passAgreement >= CONFIG.confidenceThreshold &&
      passCoverage >= CONFIG.confidenceThreshold &&
      ocrConfidence !== null &&
      ocrConfidence >= CONFIG.confidenceThreshold &&
      (item.variantSupport ?? 0) >=
        CONFIG.minimumVariantSupport
    ) {
      status = 'high_confidence';

    } else {
      status = 'needs_review';
    }

    fields[field] = {
      label: field,

      value: hasValue ? data[field] : null,

      source,

      confidence: {
        agreement: passAgreement,

        passAgreement,

        detectedAgreement:
          item.detectedAgreement ?? 0,

        coverage: passCoverage,

        passCoverage,

        ocr: ocrConfidence,

        tesseract: ocrConfidence,

        variantSupport:
          item.variantSupport ?? 0,

        totalVariants:
          item.totalVariants ?? 0,

        variantCoverage:
          item.variantCoverage ?? 0,

        variantAgreement:
          item.variantAgreement ?? 0,

        detectedPasses:
          item.detectedPasses ?? 0,

        matchingPasses:
          item.matchingPasses ?? 0,

        targetedVotes:
          item.targetedVotes ?? 0,

        targetedPasses:
          item.targetedPasses ?? [],

        targetedOCR:
          targetedOCRConfidence,

        targetedTesseract:
          targetedOCRConfidence,

        supportingPasses:
          item.passes ?? []
      },

      validation: relevantChecks,

      alternatives: item.alternatives || [],

      conflict: item.conflict || false,

      recoveryMethod:
        item.recoveryMethod || null,

      status,

      color: {
        high_confidence: 'green',
        calculated: 'blue',
        needs_review: 'orange',
        incorrect: 'red',
        not_detected: 'gray'
      }[status]
    };
  }

  return fields;
}

// ==================================================
// MAIN SCANNER
// ==================================================

async function scanElectricityBillWithBackend(file, onProgress, backend) {
  if (!file) {
    throw new Error('Please select a bill image.');
  }

  if (!(file instanceof Blob)) {
    throw new Error('The selected file is not a valid image.');
  }

  const scanStartedAt = getTime();

  const timings = {
    initialization: 0,
    preprocessing: 0,
    initialOCR: 0,
    consensus: 0,
    targetedOCR: 0,
    recovery: 0,
    validation: 0,
    total: 0
  };

  let actualBackend = backend;
  const report = (percent, details) => {
    if (typeof onProgress === 'function') {
      const engineLabel = actualBackend === 'webgpu' ? 'GPU · WebGPU' : actualBackend === 'wasm' ? 'CPU · WASM' : 'GPU-first · Auto provider';
      onProgress(percent, { ...details, backend: actualBackend, engineLabel });
    }
  };

  const results = [];

  let currentPass = 0;

  let attemptedTargetedPasses = 0;

  try {
    // ----------------------------------------------
    // PHASE 0: ENGINE INITIALIZATION
    // ----------------------------------------------

    report(2, {
      stage: 'initialization',

      message: 'Loading PaddleOCR engine...',

      pass: 0,

      totalPasses: 3
    });

    let phaseStartedAt = getTime();

    const ocr = await loadPaddleOCR(backend);
    // An explicitly created WASM engine must never be relabelled GPU from
    // unrelated runtime metadata returned by a later recognition pass.
    actualBackend = backend === 'wasm' ? 'wasm' : detectOCRProvider(ocr);
    report(3, { stage: 'engine', message: actualBackend === 'webgpu' ? 'Using GPU · WebGPU.' : actualBackend === 'wasm' ? 'Using CPU · WASM.' : 'GPU-first automatic provider selected; checking runtime.' });

    timings.initialization = Math.round(
      getTime() - phaseStartedAt
    );

    // ----------------------------------------------
    // IMAGE PREPROCESSING
    // ----------------------------------------------

    report(5, {
      stage: 'preprocessing',

      message: 'Preparing bill image...',

      pass: 0,

      totalPasses: 3
    });

    phaseStartedAt = getTime();

    const images = await preprocessImage(file);

    timings.preprocessing = Math.round(
      getTime() - phaseStartedAt
    );

    const initialPasses = images.length;

    // ----------------------------------------------
    // PHASE 1: THREE INITIAL PASSES
    // ----------------------------------------------

    phaseStartedAt = getTime();

    for (
      let imageIndex = 0;
      imageIndex < images.length;
      imageIndex++
    ) {
      const variant = CONFIG.variants[imageIndex];

      report(
        5 + Math.round(
          (imageIndex / initialPasses) * 70
        ),
        {
          stage: 'recognition',

          message: `Recognizing ${variant} image...`,

          pass: imageIndex + 1,

          totalPasses: initialPasses,

          variant
        }
      );

      // Give the browser a chance to paint the latest stage/percentage
      // before starting an expensive inference pass.
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));

      const [data] = await ocr.predict(
        images[imageIndex]
      );
      const reportedProvider = backend === 'wasm' ? 'wasm' : detectOCRProvider(ocr, data?.runtime);
      if (reportedProvider !== 'auto') {
        actualBackend = reportedProvider;
        report(5 + Math.round((imageIndex / initialPasses) * 70), { stage: 'recognition', message: actualBackend === 'webgpu' ? 'Using GPU · WebGPU.' : 'Using CPU · WASM.' });
      }

      if (!data) {
        throw new Error(
          `PaddleOCR returned no result for ${variant} image.`
        );
      }

      const rows = reconstructRows(data);

      const text = getOCRText(data);

      const extracted = parseElectricityBillText(
        text,
        rows
      );

      currentPass++;

      results.push({
        pass: currentPass,

        variant,

        pageMode: null,

        text,

        parsed: extracted.parsed,

        evidence: extracted.evidence,

        rows,

        metrics: data.metrics || null,

        runtime: data.runtime || null
      });

      report(
        5 + Math.round(
          (currentPass / initialPasses) * 70
        ),
        {
          stage: 'recognition',

          message:
            `Completed OCR pass ${currentPass} of ${initialPasses}`,

          pass: currentPass,

          totalPasses: initialPasses
        }
      );
    }

    timings.initialOCR = Math.round(
      getTime() - phaseStartedAt
    );

    // ----------------------------------------------
    // PHASE 2: INITIAL CONSENSUS
    // ----------------------------------------------

    report(78, {
      stage: 'consensus',

      message: 'Comparing OCR candidates...',

      pass: currentPass,

      totalPasses: initialPasses
    });

    phaseStartedAt = getTime();

    let consensus = selectConsensus(results);

    timings.consensus = Math.round(
      getTime() - phaseStartedAt
    );

    // ----------------------------------------------
    // PHASE 3: TARGETED OCR
    // ----------------------------------------------

    const ambiguousFields =
      getAmbiguousFields(consensus);

    const adaptivePassCount =
      ambiguousFields.length;

    const plannedPasses =
      initialPasses + adaptivePassCount;

    const targetedResults = [];

    phaseStartedAt = getTime();

    if (adaptivePassCount > 0) {
      report(81, {
        stage: 'adaptive',

        message:
          `Resolving ${adaptivePassCount} ambiguous field(s)...`,

        pass: currentPass,

        totalPasses: plannedPasses,

        fields: ambiguousFields
      });

      for (const field of ambiguousFields) {
        const nextPass = currentPass + 1;

        report(
          81 + Math.round(
            (
              attemptedTargetedPasses /
              adaptivePassCount
            ) * 7
          ),
          {
            stage: 'adaptive',

            message: `Rechecking ${field}...`,

            pass: nextPass,

            totalPasses: plannedPasses,

            field
          }
        );

        const targeted = await runTargetedOCR(
          ocr,
          field,
          results,
          images,
          nextPass
        );

        attemptedTargetedPasses++;

        currentPass++;

        if (targeted) {
          results.push(targeted);

          targetedResults.push(targeted);
        }
      }
    }

    timings.targetedOCR = Math.round(
      getTime() - phaseStartedAt
    );

    // Targeted results are supplementary.
    // They do not increase initial-pass agreement.
    phaseStartedAt = getTime();

    consensus = selectConsensus(results);

    timings.consensus += Math.round(
      getTime() - phaseStartedAt
    );

    // ----------------------------------------------
    // PHASE 4: MATHEMATICAL RECOVERY
    // ----------------------------------------------

    report(90, {
      stage: 'recovery',

      message:
        'Recovering missing values mathematically...',

      pass: currentPass,

      totalPasses: plannedPasses
    });

    phaseStartedAt = getTime();

    const recovered = recoverMissingValues(
      consensus.output,
      consensus.evidence
    );

    timings.recovery = Math.round(
      getTime() - phaseStartedAt
    );

    // ----------------------------------------------
    // PHASE 5: VALIDATION
    // ----------------------------------------------

    report(94, {
      stage: 'validation',

      message:
        'Checking financial and meter calculations...',

      pass: currentPass,

      totalPasses: plannedPasses
    });

    phaseStartedAt = getTime();

    const validations = validateFields(
      recovered.data,
      consensus.evidence
    );

    timings.validation = Math.round(
      getTime() - phaseStartedAt
    );

    // ----------------------------------------------
    // PHASE 6: FINAL FIELD RESULTS
    // ----------------------------------------------

    const fields = buildFieldResults(
      recovered.data,
      consensus.evidence,
      validations
    );

    const financialStatus =
      validations.financialTotal?.status || 'not_checkable';

    const unresolvedFields = Object.entries(fields)
      .filter(([, field]) =>
        field.status === 'needs_review' ||
        field.status === 'incorrect' ||
        field.status === 'not_detected'
      )
      .map(([name]) => name);

    // ----------------------------------------------
    // PERFORMANCE METRICS
    // ----------------------------------------------

    timings.total = Math.round(
      getTime() - scanStartedAt
    );

    // ----------------------------------------------
    // FINAL RESULT
    // ----------------------------------------------

    const result = {
      ...recovered.data,

      engine: 'PaddleOCR.js PP-OCRv6 Tiny',
      executionBackend: actualBackend,
      executionEngine: actualBackend === 'webgpu' ? 'GPU · WebGPU' : actualBackend === 'wasm' ? 'CPU · WASM' : 'GPU-first · Auto provider',

      fields,

      validations,

      recovery: recovered.recovery,

      timings,

      // Agreement percentages, not probabilities.
      confidence: Object.fromEntries(
        Object.entries(fields).map(([key, field]) => [
          key,
          field.confidence.agreement
        ])
      ),

      arithmeticValid:
        financialStatus === 'passed'
          ? true
          : financialStatus === 'failed'
            ? false
            : null,

      arithmeticStatus: financialStatus,

      passesCompleted: results.length,

      initialPassesCompleted: initialPasses,

      targetedPassesCompleted:
        targetedResults.length,

      targetedPassesAttempted:
        attemptedTargetedPasses,

      rawText: results.map(item => ({
        pass: item.pass,

        variant: item.variant,

        pageMode: null,

        targetField: item.targetField || null,

        text: item.text
      })),

      reconstructedRows:
        results[0]?.rows || [],

      debug: {
        engine: 'PaddleOCR.js PP-OCRv6 Tiny',

        initialPasses,

        adaptivePasses:
          targetedResults.length,

        attemptedTargetedPasses,

        ambiguousFields,

        unresolvedFields,

        timings: { ...timings },

        passes: results.map(item => ({
          pass: item.pass,

          variant: item.variant,

          targetField: item.targetField || null,

          parsed: item.parsed,

          metrics: item.metrics || null,

          runtime: item.runtime || null
        })),

        candidates: Object.fromEntries(
          ALL_FIELDS.map(field => [
            field,

            groupCandidates(results, field).map(item => ({
              value: item.value,

              passVotes: item.passVotes,

              variantSupport: item.variantSupport,

              targetedVotes: item.targetedVotes,

              passes: item.passes,

              targetedPasses: item.targetedPasses,

              averageConfidence: Math.round(
                item.averageConfidence
              ),

              averageLabelConfidence: Math.round(
                item.averageLabelConfidence
              ),

              averageTargetedConfidence: Math.round(
                item.averageTargetedConfidence
              ),

              score: Math.round(item.score)
            }))
          ])
        )
      }
    };

    console.log('UnitShare OCR passes:', results);

    console.log('UnitShare consensus:', consensus);

    console.log('UnitShare recovery:', recovered);

    console.log('UnitShare validations:', validations);

    console.log('UnitShare timings:', timings);

    console.log('UnitShare final result:', result);

    report(100, {
      stage: 'completed',

      message: 'Bill scanning completed.',

      pass: results.length,

      totalPasses: results.length,

      score: Object.values(fields).filter(
        field =>
          field.status === 'high_confidence'
      ).length,

      unresolvedFields,

      timings
    });

    return result;

  } catch (error) {
    console.error('PaddleOCR scanning error:', error);

    throw new Error(
      `Bill scanning failed: ${
        error?.message || 'Unknown OCR error.'
      }`
    );
  }
}


// GPU-first public entry point. A GPU inference failure invalidates the entire
// partial run, disposes the lost engine, and reruns the same image from scratch
// on CPU/WASM. There is never simultaneous CPU/GPU OCR execution.
export async function scanElectricityBill(file, onProgress) {
  const emit = (percent, details) => {
    if (typeof onProgress === 'function') onProgress(percent, details);
  };

  let preferredBackend = activeOCRBackend || 'webgpu';
  if (preferredBackend === 'wasm') {
    try {
      const result = await scanElectricityBillWithBackend(file, onProgress, 'wasm');
      return result;
    } catch (error) {
      throw error;
    }
  }

  try {
    emit(1, { stage: 'engine', backend: 'webgpu', engineLabel: 'GPU · WebGPU', message: 'Starting GPU-accelerated OCR...' });
    const result = await scanElectricityBillWithBackend(file, onProgress, 'webgpu');
    return result;
  } catch (gpuError) {
    console.error('GPU OCR failed; falling back to CPU/WASM and restarting the scan.', gpuError);
    await disposePaddleOCREngine('webgpu');
    const reason = gpuError?.message || 'GPU inference failed.';
    emit(3, {
      stage: 'fallback',
      backend: 'wasm',
      engineLabel: 'CPU · WASM',
      fallbackReason: reason,
      message: 'GPU failed · Switching to CPU/WASM. Restarting bill scan...'
    });
    try {
      await loadPaddleOCR('wasm');
    } catch (cpuInitError) {
      throw new Error(`GPU failed (${reason}); CPU/WASM fallback could not initialize: ${cpuInitError?.message || 'Unknown error.'}`);
    }
    const result = await scanElectricityBillWithBackend(file, onProgress, 'wasm');
    result.gpuFallback = true;
    result.gpuFallbackReason = reason;
    return result;
  }
}
