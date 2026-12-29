
import { scanElectricityBill, warmupPaddleOCR } from './ocr.js?v=20261229-16';
import { computeBillSplit } from './calculator.js';
import { renderCharts, clearCharts, getPrimaryChartImage, getSecondaryChartImage } from './charts.js';
import {
  buildReportMetadata,
  buildReportTablesHTML,
  exportReportPDF
} from './report.js?v=20261229-5';

const state = {
  entryMode: 'auto',
  tempScannedData: null,
  lastCalc: null,
  reportGenerated: false,
  reportFilename: 'UnitShare_Report.pdf',
  previewUrl: null,
  scanRequestId: 0,
  scanInProgress: false,
  zoomScale: 1,
  zoomX: 0,
  zoomY: 0,
  zoomDragging: false,
  taxDerivedField: null,
  taxOutputField: null,
  taxInputOrder: [],
  zoomStartX: 0,
  zoomStartY: 0
};

// --------------------------------------------------
// Helpers
// --------------------------------------------------

function updateOCRExecutionStatus(backend, message = '', fallbackReason = null) {
  const status = getElement('ocrEngineStatus');
  const tag = getElement('ocrEngineStatusTag');
  const normalized = backend === 'webgpu' ? 'webgpu' : backend === 'wasm' ? 'wasm' : 'auto';

  status.classList.remove('engine-gpu', 'engine-cpu', 'engine-auto', 'engine-fallback');
  status.classList.add(normalized === 'webgpu' ? 'engine-gpu' : normalized === 'wasm' ? 'engine-cpu' : 'engine-auto');
  if (fallbackReason) status.classList.add('engine-fallback');

  tag.textContent = normalized === 'webgpu' ? 'GPU · WEBGPU' : normalized === 'wasm' ? 'CPU · WASM' : 'AUTO';
  status.querySelector('[data-engine-message]').textContent = message || (
    normalized === 'webgpu' ? 'Running OCR on WebGPU.' :
    normalized === 'wasm' ? 'Running OCR on CPU/WASM.' :
    'OCR provider will be confirmed by the runtime.'
  );
  if (fallbackReason) {
    status.querySelector('[data-engine-message]').textContent = `CPU/WASM fallback · ${fallbackReason}`;
  }
}

function getElement(id) {
  const element = document.getElementById(id);

  if (!element) {
    throw new Error(`Required HTML element not found: ${id}`);
  }

  return element;
}

// Returns null for missing/empty input.
// Preserves 0 as a valid number.
function readNumber(id) {
  const value = getElement(id).value.trim();

  if (value === '') return null;

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function formatCurrency(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return 'Not detected';
  }

  const amount = Number(value);
  return amount < 0 ? `−₹${Math.abs(amount).toFixed(2)}` : `₹${amount.toFixed(2)}`;
}

function updateBeforeDeductionPreview() {
  const total = readNumber('in_total');
  const enteredOthers = readNumber('in_split_others');
  // Missing Others is zero for this reporting-only value; keep the input itself blank.
  const others = enteredOthers ?? 0;
  const value = total === null ? null : total + Math.abs(others);
  getElement('beforeDeductionPreview').textContent = value === null ? '—' : formatCurrency(value);
}

function formatOCRValue(value) {
  if (value === null || value === undefined || value === '') {
    return 'Not detected';
  }

  return value;
}

function formatConfidence(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return '';
  }

  return `(${Number(value).toFixed(1)}% conf)`;
}

function setPreview(file) {
  if (state.previewUrl) {
    URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
  }

  const preview = getElement('uploadedBillPreview');

  if (!file) {
    preview.removeAttribute('src');
    return;
  }

  state.previewUrl = URL.createObjectURL(file);
  preview.src = state.previewUrl;
}

function setUploadScanning(isScanning) {
  state.scanInProgress = isScanning;
  const input = getElement('billImageInput');
  const zone = input.closest('.upload-zone');
  const help = getElement('uploadHelp');

  input.disabled = isScanning;
  zone.classList.toggle('is-disabled', isScanning);
  zone.setAttribute('aria-disabled', String(isScanning));
  zone.title = isScanning ? 'Upload is disabled until the current bill finishes scanning.' : '';
  help.textContent = isScanning
    ? 'Upload disabled while this bill is being scanned.'
    : 'JPG, PNG or WEBP · Click to browse';
  // The mode selector intentionally remains enabled during OCR. Changing
  // modes invalidates the current scan; its eventual result is ignored.
  getElement('entryModeSelect').disabled = false;
}

function getLocalDateParts() {
  const today = new Date();

  const year = today.getFullYear();
  const month = String(today.getMonth() + 1).padStart(2, '0');
  const day = String(today.getDate()).padStart(2, '0');

  return {
    month: `${year}-${month}`,
    date: `${year}-${month}-${day}`
  };
}

// --------------------------------------------------
// Navigation
// --------------------------------------------------

function showView(viewId) {
  const view = document.getElementById(viewId);
  const navButton = document.querySelector(
    `.nav-btn[data-view="${viewId}"]`
  );

  if (!view || !navButton) {
    throw new Error(`Cannot navigate to ${viewId}.`);
  }
  // Check access before hiding the current view; a locked destination must
  // never leave the application showing a blank page.
  if (navButton.disabled) return;

  document.querySelectorAll('.view').forEach(item => {
    item.classList.add('hidden');
  });

  document.querySelectorAll('.nav-btn').forEach(button => {
    button.classList.remove('active');
  });

  view.classList.remove('hidden');
  navButton.classList.add('active');
  requestAnimationFrame(() => view.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

// --------------------------------------------------
// Session reset
// --------------------------------------------------

function clearTempSessionData({ preserveUpload = false } = {}) {
  state.scanRequestId++;

  state.tempScannedData = null;
  state.lastCalc = null;
  delete window.ocrDebugResult;

  [
    'in_total',
    'in_fc',
    'in_units',
    'in_ec',
    'in_tax_amount',
    'in_split_ec',
    'in_split_fac',
    'in_split_tax',
    'in_split_others',
    'selectedHouseUnits',
    'subPrev',
    'subCurr'
  ].forEach(id => {
    const element = getElement(id);
    element.value = '';
    element.readOnly = false;
  });

  getElement('in_tax_pct').value = '';
  getElement('calcModeSelect').value = 'split';
  state.taxDerivedField = null;
  state.taxOutputField = null;
  state.taxInputOrder = [];
  ['in_ec', 'in_tax_amount', 'in_tax_pct'].forEach(id => getElement(id).classList.remove('tax-derived-value'));
  getElement('inferredHouseUnits').value = '';
  getElement('submeterEntryMode').value = 'readings';
  getElement('selectedHouseUnits').readOnly = true;
  getElement('selectedFloor').value = 'First_Floor';
  getElement('readingEntryFields').classList.remove('hidden');

  getElement('verifyBox').classList.add('hidden');
  getElement('ocrStatus').classList.add('hidden');
  OCR_REVIEW_FIELDS.forEach(({ id }) => {
    const field = getElement(id);
    field.value = '';
    field.readOnly = false;
    field.classList.remove('user-edited', 'confidence-low', 'confidence-midlow', 'confidence-midhigh', 'confidence-high');
    delete field.dataset.originalValue;
    field.removeAttribute('title');
  });
  getElement('validationList').innerHTML = '';
  getElement('validationSummary').textContent = 'Waiting for values';
  ['actualTaxAmount', 'inferredTaxRate', 'actualUnitPrice', 'totalUnitsMetric'].forEach(id => { getElement(id).textContent = '—'; });
  getElement('summaryOutput').innerHTML = '';
  getElement('insightsDetails').innerHTML = '';
  getElement('btnOpenReportModal').classList.add('hidden');
  getElement('repTablesContainer').innerHTML = '';
  getElement('repChartImg').removeAttribute('src');
  getElement('repChartImgSecondary').removeAttribute('src');
  getElement('repPeriodText').textContent = 'Billing Period: --';
  getElement('repDateText').textContent = '--';
  getElement('secondaryChartBox').classList.remove('hidden');
  clearCharts();

  if (!preserveUpload) {
    getElement('billImageInput').value = '';
    setPreview(null);
  }

  state.reportGenerated = false;
  ['navCalc', 'navResults', 'navReport'].forEach(id => {
    getElement(id).disabled = true;
  });
  updateBeforeDeductionPreview();
}

// --------------------------------------------------
// OCR review + live validation
// --------------------------------------------------

const OCR_REVIEW_FIELDS = [
  { id: 'ocr_finalRead', key: 'finalRead', confidence: 'finalRead' },
  { id: 'ocr_initialRead', key: 'initialRead', confidence: 'initialRead' },
  { id: 'ocr_units', key: 'units', confidence: 'units' },
  { id: 'ocr_fc', key: 'fc', confidence: 'fc' },
  { id: 'ocr_ec', key: 'ec', confidence: 'ec' },
  { id: 'ocr_fac', key: 'fac', confidence: 'fac' },
  { id: 'ocr_tax', key: 'tax', confidence: 'tax' },
  { id: 'ocr_others', key: 'others', confidence: 'others' },
  { id: 'ocr_total', key: 'total', confidence: 'total' },
  { id: 'ocr_lessedCons', key: 'lessedCons', confidence: 'lessedCons' },
  { id: 'ocr_netCons', key: 'netCons', confidence: 'netCons' }
];

function getReviewNumber(id) {
  const value = getElement(id).value.trim();
  if (value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function closeEnough(a, b, tolerance = 0.02) {
  return Number.isFinite(a) && Number.isFinite(b) &&
    Math.abs(a - b) <= tolerance;
}

function renderValidationItem(title, formula, status) {
  const stateLabel = status.state === 'pass'
    ? 'Verified'
    : status.state === 'fail'
      ? 'Check values'
      : 'Incomplete';

  return `<article class="validation-item ${status.state}">
    <span class="status">${stateLabel}</span>
    <strong>${title}</strong>
    <p>${formula}</p>
  </article>`;
}

function updateOCRValidations() {
  const v = {
    finalRead: getReviewNumber('ocr_finalRead'), initialRead: getReviewNumber('ocr_initialRead'),
    units: getReviewNumber('ocr_units'), fc: getReviewNumber('ocr_fc'), ec: getReviewNumber('ocr_ec'),
    fac: getReviewNumber('ocr_fac'), tax: getReviewNumber('ocr_tax'), others: getReviewNumber('ocr_others'),
    total: getReviewNumber('ocr_total'), lessedCons: getReviewNumber('ocr_lessedCons'), netCons: getReviewNumber('ocr_netCons')
  };
  const checks = [];
  const add = (name, calculation, reference, explanation, valid, complete) => {
    const status = !complete ? 'inconclusive' : valid ? 'pass' : 'fail';
    checks.push({ name, calculation, reference, explanation, status });
  };

  const meterComplete = [v.finalRead, v.initialRead, v.units].every(x => x !== null);
  const meterDifference = meterComplete ? v.finalRead - v.initialRead : null;
  add('Meter consumption',
    meterComplete ? `${v.finalRead} − ${v.initialRead} = ${meterDifference.toFixed(2)} units` : '—',
    meterComplete ? `Bill consumption: ${v.units} units.` : 'Bill consumption: —',
    meterComplete ? (closeEnough(meterDifference, v.units, 0.01) ? 'The calculated consumption matches the bill.' : 'The calculated consumption does not match the bill.') : 'Requires Final Read, Init Read and Consumption.',
    meterComplete && closeEnough(meterDifference, v.units, 0.01), meterComplete);

  const lessedComplete = [v.units, v.lessedCons, v.netCons].every(x => x !== null);
  const netCalculated = lessedComplete ? v.units - v.lessedCons : null;
  add('Net consumption',
    lessedComplete ? `${v.units} − ${v.lessedCons} = ${netCalculated.toFixed(2)} units` : '—',
    lessedComplete ? `Bill net consumption: ${v.netCons} units.` : 'Bill net consumption: —',
    lessedComplete ? (closeEnough(netCalculated, v.netCons, 0.01) ? 'The calculated net consumption matches the bill.' : 'The calculated net consumption does not match the bill.') : 'Requires Consumption, Lessed Cons and Net Cons.',
    lessedComplete && closeEnough(netCalculated, v.netCons, 0.01), lessedComplete);

  const financialComplete = [v.total, v.fc, v.ec, v.fac, v.tax, v.others].every(x => x !== null);
  const totalCalculated = financialComplete ? v.fc + v.ec + v.fac + v.tax + v.others : null;
  add('Bill component total',
    financialComplete ? `${formatCurrency(v.fc)} + ${formatCurrency(v.ec)} + ${formatCurrency(v.fac)} + ${formatCurrency(v.tax)} + (${formatCurrency(v.others)}) = ${formatCurrency(totalCalculated)}` : '—',
    financialComplete ? `Bill total: ${formatCurrency(v.total)}.` : 'Bill total: —',
    financialComplete ? (closeEnough(totalCalculated, v.total) ? 'The calculated component total matches the bill.' : 'The calculated component total does not match the bill.') : 'Requires FC, EC, FAC, Tax, Others and Total.',
    financialComplete && closeEnough(totalCalculated, v.total), financialComplete);

  const taxComplete = financialComplete;
  const taxCalculated = taxComplete ? (v.total - v.others) - (v.fc + v.ec + v.fac) : null;
  add('Tax cross-check',
    taxComplete ? `(${formatCurrency(v.total)} − (${formatCurrency(v.others)})) − (${formatCurrency(v.fc)} + ${formatCurrency(v.ec)} + ${formatCurrency(v.fac)}) = ${formatCurrency(taxCalculated)}` : '—',
    taxComplete ? `Extracted tax: ${formatCurrency(v.tax)}.` : 'Extracted tax: —',
    taxComplete ? (closeEnough(taxCalculated, v.tax) ? 'The calculated tax matches the extracted tax.' : 'The calculated tax does not match the extracted tax.') : 'Requires all financial components.',
    taxComplete && closeEnough(taxCalculated, v.tax), taxComplete);

  const fcCalculated = taxComplete ? (v.total - v.others) - (v.ec + v.fac + v.tax) : null;
  add('Fixed charge cross-check',
    taxComplete ? `(${formatCurrency(v.total)} − (${formatCurrency(v.others)})) − (${formatCurrency(v.ec)} + ${formatCurrency(v.fac)} + ${formatCurrency(v.tax)}) = ${formatCurrency(fcCalculated)}` : '—',
    taxComplete ? `Bill fixed charge: ${formatCurrency(v.fc)}.` : 'Bill fixed charge: —',
    taxComplete ? (closeEnough(fcCalculated, v.fc) ? 'The calculated fixed charge matches the bill.' : 'The calculated fixed charge does not match the bill.') : 'Requires all financial components.',
    taxComplete && closeEnough(fcCalculated, v.fc), taxComplete);

  getElement('validationList').innerHTML = checks.map(check => {
    const label = check.status === 'pass' ? 'Verified' : check.status === 'fail' ? 'Check values' : 'Incomplete';
    return `<article class="validation-item ${check.status}">
      <div class="validation-card-heading"><strong>${check.name}</strong><span class="status">${label}</span></div>
      <span class="validation-detail-label">Calculation</span>
      <code class="validation-formula">${check.calculation}</code>
      <div class="validation-divider"></div>
      <span class="validation-detail-label">Verification details</span>
      <p class="validation-reference">${check.reference}</p>
      <p class="validation-explanation">${check.explanation}</p>
    </article>`;
  }).join('');

  const completed = checks.filter(x => x.status !== 'inconclusive').length;
  const passed = checks.filter(x => x.status === 'pass').length;
  const failed = checks.filter(x => x.status === 'fail').length;
  const summary = getElement('validationSummary');
  if (!completed) { summary.textContent = 'Waiting for values'; summary.className = 'validation-summary'; }
  else if (failed) { summary.textContent = `${failed} check${failed === 1 ? '' : 's'} need attention`; summary.className = 'validation-summary validation-failed'; }
  else if (completed === checks.length) { summary.textContent = 'All checks verified'; summary.className = 'validation-summary validation-passed'; }
  else { summary.textContent = `${passed} verified · ${checks.length - completed} incomplete`; summary.className = 'validation-summary'; }

  // Overall success requires every required check to be complete and passing.
  // Re-evaluate on every field edit so manual corrections update this banner.
  const auditBadge = getElement('v_auditBadge');
  const allChecksPassed = checks.length > 0 && checks.every(x => x.status === 'pass');
  if (allChecksPassed) {
    auditBadge.textContent = 'OCR arithmetic check passed · All required values are complete and verified.';
    auditBadge.style.background = '#f0f8f4';
    auditBadge.style.color = '#237b55';
  } else if (failed > 0) {
    auditBadge.textContent = completed < checks.length
      ? 'OCR arithmetic check found a mismatch · Some checks are also incomplete.'
      : 'OCR arithmetic check found a mismatch · Review the highlighted values.';
    auditBadge.style.background = '#fff5f3';
    auditBadge.style.color = '#bd4b3f';
  } else {
    auditBadge.textContent = completed > 0
      ? 'OCR arithmetic check incomplete · Complete the missing values to verify all checks.'
      : 'OCR arithmetic check pending · Complete the required values below.';
    auditBadge.style.background = '#fff9ed';
    auditBadge.style.color = '#a66a16';
  }

  const actualEcPerUnit = v.ec !== null && v.units > 0 ? v.ec / v.units : null;
  const inferredTaxRate = v.tax !== null && v.ec !== null && v.ec > 0 ? v.tax / v.ec * 100 : null;
  getElement('actualTaxAmount').textContent = v.tax === null ? '—' : formatCurrency(v.tax);
  getElement('inferredTaxRate').textContent = inferredTaxRate === null ? '—' : `${inferredTaxRate.toFixed(2)}%`;
  getElement('actualUnitPrice').textContent = actualEcPerUnit === null ? '—' : `${formatCurrency(actualEcPerUnit)} / unit`;
  getElement('totalUnitsMetric').textContent = v.units === null ? '—' : `${v.units.toLocaleString('en-IN')} units`;
  return { ...v, validationRows: checks.map(x => ({ name: x.name, calculation: x.calculation, reference: x.reference, explanation: x.explanation, result: x.status })) };
}

function displayOCRResults(extracted) {
  const confidence = extracted.confidence || {};
  const fieldDetails = extracted.fields || {};

  OCR_REVIEW_FIELDS.forEach(field => {
    const input = getElement(field.id);
    const value = extracted[field.key];
    const score = fieldDetails[field.key]?.confidence?.agreement ?? confidence[field.confidence] ?? null;

    input.value = value === null || value === undefined ? '' : value;
    input.classList.remove('user-edited', 'confidence-low', 'confidence-midlow', 'confidence-midhigh', 'confidence-high');
    input.dataset.originalValue = input.value;

    if (score !== null && score !== undefined && Number.isFinite(Number(score))) {
      const numericScore = Number(score);
      const band = numericScore < 40 ? 'confidence-low'
        : numericScore < 60 ? 'confidence-midlow'
          : numericScore < 80 ? 'confidence-midhigh'
            : 'confidence-high';
      input.classList.add(band);
      input.title = `${numericScore.toFixed(1)}% agreement across OCR passes`;
    } else {
      input.classList.add('confidence-midlow');
      input.title = 'Agreement score not available';
    }
  });

  // The audit banner is driven by live field validations, not the OCR
  // engine's initial snapshot, which may only cover a subset of checks.
  updateOCRValidations();
}

function approveExtractedData() {
  if (!state.tempScannedData) return;

  const editedValues = updateOCRValidations();
  OCR_REVIEW_FIELDS.forEach(field => {
    if (editedValues[field.key] !== null) {
      state.tempScannedData[field.key] = editedValues[field.key];
    }
  });

  populateFromTempScan();
  updateBeforeDeductionPreview();
  getElement('navCalc').disabled = false;
  applyModeConstraints();
  showView('view-calc');
}

// --------------------------------------------------
// OCR upload and scanning
// --------------------------------------------------

async function handleBillUpload(event) {
  if (state.scanInProgress) {
    event.target.value = '';
    return;
  }

  const file = event.target.files.item(0);

  if (!file) return;
  // Allow the same image to be selected again later. The File object remains valid.
  event.target.value = '';

  // A new bill invalidates every value and every downstream section from
  // the previous bill before the new OCR scan begins.
  clearTempSessionData({ preserveUpload: true });
  const requestId = ++state.scanRequestId;
  setUploadScanning(true);

  setPreview(file);

  const status = getElement('ocrStatus');
  const stage = getElement('ocrStageText');
  const progress = getElement('ocrProgress');

  status.classList.remove('hidden');
  getElement('verifyBox').classList.add('hidden');

  stage.textContent = 'Preparing bill image...';
  updateOCRExecutionStatus('auto', 'Checking the OCR execution provider…');
  progress.textContent = '0%';
  getElement('ocrProgressBar').style.transform = 'scaleX(0)';

  try {
    const extracted = await scanElectricityBill(file, (pct, details) => {
      // Ignore progress from an older scan.
      if (requestId !== state.scanRequestId) return;

      const normalizedProgress = Math.max(0, Math.min(100, Number(pct) || 0));
      const progressBar = getElement('ocrProgressBar');
      // Update the label and fill together; transform avoids Android's delayed
      // width/flex repaint, which could leave the fill one OCR stage behind.
      progress.textContent = `${normalizedProgress}%`;
      progressBar.style.transform = `scaleX(${normalizedProgress / 100})`;

      if (details?.message) {
        stage.textContent = details.message;
      }
      if (details?.backend) {
        updateOCRExecutionStatus(details.backend, details.engineLabel || '', details.fallbackReason || null);
      }
    });
    

    // Ignore an older scan if another upload started meanwhile.
    if (requestId !== state.scanRequestId) return;

    if (!extracted) {
      throw new Error('OCR returned no result.');
    }

    window.ocrDebugResult = extracted;

    state.tempScannedData = extracted;

    displayOCRResults(extracted);

    status.classList.add('hidden');
    getElement('verifyBox').classList.remove('hidden');
    requestAnimationFrame(() => getElement('verifyBox').scrollIntoView({ behavior: 'smooth', block: 'start' }));

  } catch (error) {
    if (requestId !== state.scanRequestId) return;

    status.classList.add('hidden');

    alert(
      `OCR Error: ${error.message}. Switching to Manual Mode.`
    );

    setEntryMode('manual');
  } finally {
    // The picker becomes available only after this scan has fully settled.
    setUploadScanning(false);
  }
}

// --------------------------------------------------
// Entry modes
// --------------------------------------------------

function setEntryMode(mode) {
  if (mode !== 'auto' && mode !== 'manual') return;

  // Switching modes invalidates any in-flight OCR request immediately. The
  // OCR engine may finish its current inference internally, but its progress,
  // errors and results are ignored because clearTempSessionData increments
  // scanRequestId. Keep the upload locked until that inference settles.
  clearTempSessionData();
  state.entryMode = mode;
  getElement('entryModeSelect').value = mode;
  getElement('autoPanel').classList.toggle('hidden', mode !== 'auto');
  getElement('manualIntroPanel').classList.toggle('hidden', mode !== 'manual');
  showView('view-source');
}

// --------------------------------------------------
// Transfer OCR results into calculator
// --------------------------------------------------

function populateOCRField(inputId, value, confidence) {
  const input = getElement(inputId);

  // Null means unreadable. Zero is a valid OCR result.
  if (value === null || value === undefined || value === '') {
    input.value = '';
    input.readOnly = false;
    return;
  }

  input.value = value;

  // Lock only values with sufficient reported confidence.
  // Missing confidence means the user should be able to correct it.
  input.readOnly =
    confidence !== null &&
    confidence !== undefined &&
    Number.isFinite(Number(confidence)) &&
    Number(confidence) >= 60;
}

function populateFromTempScan() {
  const data = state.tempScannedData;

  if (!data) return;

  const confidence = data.confidence || {};

  populateOCRField('in_total', data.total, confidence.total);
  populateOCRField('in_fc', data.fc, confidence.fc);
  populateOCRField('in_units', data.units, confidence.units);
  populateOCRField('in_ec', data.ec, confidence.ec);
  populateOCRField('in_tax_amount', data.tax, confidence.tax);
  // These two fields belong to the editable live tax calculator. OCR confidence
  // must not lock them; any pair of EC, tax amount and tax rate is valid input.
  getElement('in_ec').readOnly = false;
  getElement('in_tax_amount').readOnly = false;
  getElement('in_tax_pct').readOnly = false;
  populateOCRField('in_split_ec', data.ec, confidence.ec);
  populateOCRField('in_split_fac', data.fac, confidence.fac);
  populateOCRField('in_split_tax', data.tax, confidence.tax);
  populateOCRField('in_split_others', data.others, confidence.others);

}

// --------------------------------------------------
// Calculator mode constraints
// --------------------------------------------------

function applyModeConstraints() {
  const mode = getElement('calcModeSelect').value;
  const isTax = mode === 'tax';

  getElement('splitSection').classList.toggle('hidden', isTax);
  getElement('taxSection').classList.toggle('hidden', !isTax);
  getElement('btnCalculate').classList.toggle('hidden', isTax);
  const canReport = !isTax && state.lastCalc?.mode === 'split';
  getElement('btnOpenReportModal').classList.toggle('hidden', !canReport);
  // Report navigation stays locked until the user completes Generate Report.
  getElement('navReport').disabled = !canReport || !state.reportGenerated;

  if (isTax) {
    // Tax calculation stays on this page. All three fields must remain editable:
    // OCR confidence locks apply to bill-review fields, not this what-if calculator.
    ['in_ec', 'in_tax_amount', 'in_tax_pct'].forEach(id => {
      getElement(id).readOnly = false;
      getElement(id).disabled = false;
    });
    getElement('navResults').disabled = true;
    getElement('navReport').disabled = true;
    updateLiveTaxCalculation(null);
  } else {
    getElement('navResults').disabled = !state.lastCalc || state.lastCalc.mode !== 'split';
  }
  updateFloorLabelsAndUnits();
}

function selectTaxOutput(fieldId) {
  const ids = ['in_ec', 'in_tax_amount', 'in_tax_pct'];
  if (!ids.includes(fieldId)) return;

  state.taxOutputField = fieldId;
  state.taxDerivedField = null;
  state.taxInputOrder = ids.filter(id => id !== fieldId);
  getElement(fieldId).value = '';
  updateLiveTaxCalculation(null);
}

function updateLiveTaxCalculation(changedId) {
  const ids = ['in_ec', 'in_tax_amount', 'in_tax_pct'];
  const values = Object.fromEntries(ids.map(id => [id, readNumber(id)]));

  // Editing the chosen output returns the calculator to automatic mode.
  if (changedId && changedId === state.taxOutputField) {
    state.taxOutputField = null;
    state.taxInputOrder = ids.filter(id => id !== changedId && values[id] !== null);
    state.taxInputOrder.push(changedId);
  }

  if (state.taxInputOrder.length === 0) {
    state.taxInputOrder = ids.filter(id => values[id] !== null);
  }

  if (changedId) {
    if (values[changedId] === null) {
      const previousDerived = state.taxDerivedField;
      state.taxInputOrder = state.taxInputOrder.filter(id => id !== changedId);
      if (previousDerived && previousDerived !== changedId) getElement(previousDerived).value = '';
      state.taxDerivedField = null;
    } else {
      state.taxInputOrder = state.taxInputOrder.filter(id => id !== changedId);
      state.taxInputOrder.push(changedId);
    }
  }

  let targetId = state.taxOutputField;
  let sourcePair;
  if (targetId) {
    sourcePair = ids.filter(id => id !== targetId && values[id] !== null);
    if (sourcePair.length < 2) {
      getElement(targetId).value = '';
      values[targetId] = null;
      state.taxDerivedField = null;
    }
  } else {
    const availableInputs = state.taxInputOrder.filter(id => values[id] !== null);
    sourcePair = availableInputs.slice(-2);
    targetId = ids.find(id => !sourcePair.includes(id));
  }

  if (sourcePair.length === 2 && targetId) {
    let derived = null;
    if (targetId === 'in_ec' && values.in_tax_pct > 0) derived = values.in_tax_amount / (values.in_tax_pct / 100);
    else if (targetId === 'in_tax_amount' && values.in_ec >= 0 && values.in_tax_pct >= 0) derived = values.in_ec * (values.in_tax_pct / 100);
    else if (targetId === 'in_tax_pct' && values.in_ec > 0) derived = values.in_tax_amount / values.in_ec * 100;

    if (derived !== null && Number.isFinite(derived) && derived >= 0) {
      const rounded = Number(derived.toFixed(targetId === 'in_tax_pct' ? 4 : 2));
      getElement(targetId).value = String(rounded);
      values[targetId] = rounded;
      state.taxDerivedField = targetId;
    } else {
      getElement(targetId).value = '';
      values[targetId] = null;
      state.taxDerivedField = null;
    }
  } else if (!state.taxOutputField) {
    state.taxDerivedField = null;
  }

  ids.forEach(id => {
    getElement(id).classList.toggle('tax-derived-value', id === state.taxDerivedField);
    const card = getElement(id).closest('.tax-live-field');
    const isOutput = id === state.taxOutputField || id === state.taxDerivedField;
    card.classList.toggle('tax-output-selected', isOutput);
    const toggle = card.querySelector('.tax-output-toggle');
    toggle.classList.toggle('is-selected', isOutput);
    toggle.setAttribute('aria-pressed', String(isOutput));
    toggle.textContent = isOutput ? '✓ Output selected' : 'Set as output';
  });

  const taxHints = {
    in_ec: ['taxEcHint', 'Blue · Bill component'],
    in_tax_amount: ['taxAmountHint', 'Orange · Bill component'],
    in_tax_pct: ['taxPctHint', 'Green · Rate']
  };
  ids.forEach(id => {
    const [hintId, normalText] = taxHints[id];
    getElement(hintId).textContent = id === state.taxDerivedField || id === state.taxOutputField ? 'Calculated output' : normalText;
  });
}


// --------------------------------------------------
// Floor and unit calculations
// --------------------------------------------------

function updateFloorLabelsAndUnits() {
  const selectedFloor = getElement('selectedFloor').value;
  const selectedGroup = getElement('selectedFloor').closest('.selected-floor-group');
  selectedGroup.classList.toggle('floor-first-active', selectedFloor === 'First_Floor');
  selectedGroup.classList.toggle('floor-ground-active', selectedFloor === 'GND_Floor');
  getElement('selectedFloor').classList.toggle('floor-select-first', selectedFloor === 'First_Floor');
  getElement('selectedFloor').classList.toggle('floor-select-ground', selectedFloor === 'GND_Floor');
  const inferredGroup = getElement('inferredFloorDisplay').closest('.inferred-floor-group');
  const inferredFloor = selectedFloor === 'GND_Floor' ? 'First_Floor' : 'GND_Floor';
  inferredGroup.classList.toggle('floor-first-active', inferredFloor === 'First_Floor');
  inferredGroup.classList.toggle('floor-ground-active', inferredFloor === 'GND_Floor');

  getElement('inferredFloorDisplay').value = inferredFloor === 'GND_Floor' ? 'Ground Floor' : 'First Floor';
  const inferredName = inferredFloor === 'GND_Floor' ? 'Ground floor' : 'First floor';
  getElement('inferredFloorHeading').textContent = `${inferredName} · Automatically inferred`;

  getElement('lblSelectedUnits').textContent =
    `${selectedFloor === 'GND_Floor' ? 'Ground floor' : 'First floor'} · Units consumed`;

  getElement('lblInferredUnits').textContent =
    `${inferredName} · Units (inferred)`;

  const totalUnits = readNumber('in_units');
  const selectedUnits = readNumber('selectedHouseUnits');

  if (totalUnits === null || selectedUnits === null) {
    getElement('inferredHouseUnits').value = '';
    return;
  }

  getElement('inferredHouseUnits').value =
    Math.max(0, totalUnits - selectedUnits);
}

// --------------------------------------------------
// Calculator execution
// --------------------------------------------------

function calculateBill() {
  const mode = getElement('calcModeSelect').value;

  try {
    if (mode === 'split') {
      const currentReading = getElement('subCurr').value.trim();

      const scanned = state.tempScannedData || {};
      const scannedFAC = scanned.fac;
      const enteredOthers = readNumber('in_split_others');
      const scannedOthers = enteredOthers ?? scanned.others ?? 0;

      state.lastCalc = computeBillSplit({
        total: readNumber('in_total'),
        fc: readNumber('in_fc'),
        units: readNumber('in_units'),

        selectedFloor: getElement('selectedFloor').value,

        selectedUnits: readNumber('selectedHouseUnits'),

        subPrev: getElement('subPrev').value,
        subCurr: currentReading,

        // These are informational here: the split calculation
        // already uses Total - FC for the variable component.
        fac:
          scannedFAC === null || scannedFAC === undefined
            ? 0
            : scannedFAC,

        // computeBillSplit validates this informational argument as non-negative.
        // The signed OCR value is preserved separately in billDetails below.
        others: Number.isFinite(Number(scannedOthers))
          ? Math.abs(Number(scannedOthers))
          : 0
      });

      const billDetails = {
        fc: readNumber('in_fc'),
        ec: readNumber('in_split_ec') ?? scanned.ec ?? null,
        fac: readNumber('in_split_fac') ?? scanned.fac ?? null,
        tax: readNumber('in_split_tax') ?? scanned.tax ?? null,
        // Preserve the entered or OCR-scanned signed amount; missing Others is zero.
        others: enteredOthers ?? scanned.others ?? 0,
        validationRows: state.tempScannedData ? updateOCRValidations().validationRows : []
      };
      state.lastCalc.billDetails = billDetails;
      state.lastCalc.submeterMode = getElement('submeterEntryMode').value;

    } else {
      throw new Error('Use the live tax calculator fields to calculate tax values.');
    }

    // Any new calculation invalidates a previously generated report.
    state.reportGenerated = false;
    getElement('navReport').disabled = true;
    renderSummaryCards(state.lastCalc);

    renderCharts(
      state.lastCalc,
      getElement('primaryChart'),
      getElement('secondaryChart'),
      getElement('secondaryChartBox')
    );

    getElement('navResults').disabled = false;
    getElement('navReport').disabled = true;
    getElement('btnOpenReportModal').classList.toggle('hidden', state.lastCalc.mode !== 'split');

    showView('view-results');

  } catch (error) {
    alert(error.message);
  }
}

// --------------------------------------------------
// Summary cards
// --------------------------------------------------

function renderSummaryCards(calc) {
  if (calc.mode === 'tax') {
    getElement('summaryOutput').innerHTML =
      `<div class="stat-box"><small>Energy Charge (EC)</small><div class="result-main-value">${formatCurrency(calc.ec)}</div></div>
       <div class="stat-box"><small>Tax Percentage</small><div class="result-main-value">${calc.taxPct.toFixed(2)}%</div></div>
       <div class="stat-box"><small>Tax Amount</small><div class="result-main-value">${formatCurrency(calc.taxAmount)}</div></div>`;
    getElement('insightsDetails').innerHTML = '';
    return;
  }

  const money = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
    ? `${Number(value) < 0 ? '−' : ''}₹${Math.abs(Number(value)).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
  const first = calc.selectedFloor === 'First_Floor'
    ? { units: calc.selectedUnits, payable: calc.selectedTotal, variable: calc.selectedVariable }
    : { units: calc.inferredUnits, payable: calc.inferredTotal, variable: calc.inferredVariable };
  const ground = calc.selectedFloor === 'GND_Floor'
    ? { units: calc.selectedUnits, payable: calc.selectedTotal, variable: calc.selectedVariable }
    : { units: calc.inferredUnits, payable: calc.inferredTotal, variable: calc.inferredVariable };
  const pct = units => calc.units > 0 ? units / calc.units * 100 : null;
  const effective = (payable, units) => units > 0 ? payable / units : null;
  const diff = Math.abs(first.units - ground.units);
  const more = first.units > ground.units ? 'First Floor' : ground.units > first.units ? 'Ground Floor' : null;
  const comparison = more
    ? `${more} consumed ${diff.toLocaleString('en-IN')} more ${diff === 1 ? 'unit' : 'units'} than ${more === 'First Floor' ? 'Ground Floor' : 'First Floor'}.`
    : 'Both floors consumed equal electricity.';
  const combined = calc.selectedTotal + calc.inferredTotal;
  const allocationDifference = combined - calc.total;
  const reconciled = Math.abs(allocationDifference) <= 0.02;
  const bill = calc.billDetails || {};
  const componentRows = [
    ['Fixed Charge (FC)', calc.fc],
    ['Energy Charge (EC)', bill.ec],
    ['FAC', bill.fac],
    ['Tax', bill.tax],
    ['Others', bill.others]
  ];
  const positiveComponents = componentRows.filter(([, value]) => Number.isFinite(Number(value)) && Number(value) > 0);
  const positiveComponentTotal = positiveComponents.reduce((sum, [, value]) => sum + Number(value), 0);
  const negativeOthers = Number.isFinite(Number(bill.others)) && Number(bill.others) < 0 ? Number(bill.others) : null;
  const variableBill = calc.total - calc.fc;
  getElement('summaryOutput').innerHTML =
    `<div class="stat-box floor-result-card first-floor-card"><small class="result-card-heading">First Floor · ${first.units.toLocaleString('en-IN')} units</small><div class="result-main-value">${money(first.payable)}</div></div>
     <div class="stat-box floor-result-card ground-floor-card"><small class="result-card-heading">Ground Floor · ${ground.units.toLocaleString('en-IN')} units</small><div class="result-main-value">${money(ground.payable)}</div></div>
     <div class="stat-box insight-variable-card"><small class="result-card-heading">Total bill payable</small><div class="result-main-value">${money(calc.total)}</div></div>
     <div class="stat-box insight-fixed-card"><small class="result-card-heading">Total meter consumption</small><div class="result-main-value">${calc.units.toLocaleString('en-IN')} units</div></div>`;
  getElement('insightsDetails').innerHTML = `
    <section class="insight-section"><div class="insight-section-heading"><span class="eyebrow">SECTION A</span><h3>Overall bill summary</h3></div>
      <div class="insight-metric-grid">
        <div><span>Total variable bill</span><strong>${money(variableBill)}</strong></div>
        <div><span>Total fixed charge</span><strong>${money(calc.fc)}</strong></div>
        <div><span>Fixed share per floor</span><strong>${money(calc.fixedShareEach)}</strong></div>
        <div><span>Variable rate per unit</span><strong>${money(calc.netRatePerUnit)} / unit</strong></div>
      </div>
    </section>
    <section class="insight-section"><div class="insight-section-heading"><span class="eyebrow">SECTION B</span><h3>Floor-wise consumption</h3></div>
      <div class="floor-insight-grid">
        <article class="floor-insight first-floor-insight"><h4>First Floor</h4><div class="insight-metric-grid">
          <div><span>Units consumed</span><strong>${first.units.toLocaleString('en-IN')}</strong></div>
          <div><span>Share of consumption</span><strong>${pct(first.units) === null ? '—' : `${pct(first.units).toFixed(2)}%`}</strong></div>
          <div><span>Final payable</span><strong>${money(first.payable)}</strong></div>
          <div><span>Effective cost / unit</span><strong>${effective(first.payable, first.units) === null ? '—' : `${money(effective(first.payable, first.units))} / unit`}</strong></div>
        </div></article>
        <article class="floor-insight ground-floor-insight"><h4>Ground Floor</h4><div class="insight-metric-grid">
          <div><span>Units consumed</span><strong>${ground.units.toLocaleString('en-IN')}</strong></div>
          <div><span>Share of consumption</span><strong>${pct(ground.units) === null ? '—' : `${pct(ground.units).toFixed(2)}%`}</strong></div>
          <div><span>Final payable</span><strong>${money(ground.payable)}</strong></div>
          <div><span>Effective cost / unit</span><strong>${effective(ground.payable, ground.units) === null ? '—' : `${money(effective(ground.payable, ground.units))} / unit`}</strong></div>
        </div></article>
      </div>
    </section>
    <section class="insight-section"><div class="insight-section-heading"><span class="eyebrow">SECTION C</span><h3>Consumption comparison</h3></div>
      <div class="consumption-comparison"><div><span>First Floor</span><strong>${first.units.toLocaleString('en-IN')} units</strong></div><div><span>Ground Floor</span><strong>${ground.units.toLocaleString('en-IN')} units</strong></div><div><span>Difference</span><strong>${diff.toLocaleString('en-IN')} units</strong></div><div><span>Difference / total</span><strong>${calc.units > 0 ? `${(diff / calc.units * 100).toFixed(2)}%` : '—'}</strong></div></div>
      <p class="insight-callout">${comparison}</p>
    </section>
    <section class="insight-section"><div class="insight-section-heading"><span class="eyebrow">SECTION D</span><h3>Bill composition</h3></div>
      <div class="composition-visual" aria-label="Positive bill components shown proportionally; negative Others is shown separately as a deduction">
        ${positiveComponents.map(([label,value]) => `<span title="${label}: ${money(value)}" style="width:${positiveComponentTotal > 0 ? Number(value) / positiveComponentTotal * 100 : 0}%"></span>`).join('')}
      </div>
      <div class="composition-legend">${positiveComponents.map(([label,value]) => `<span>${label}: ${money(value)}</span>`).join('')}</div>
      ${negativeOthers !== null ? `<p class="composition-deduction">Others deduction / adjustment: ${money(negativeOthers)}</p>` : ''}
      <div class="bill-composition-list">${componentRows.map(([label,value]) => `<div class="composition-row"><span>${label}${label === 'Others' && Number(value) < 0 ? ' · deduction / adjustment' : ''}</span><strong>${money(value)}</strong></div>`).join('')}
      <div class="composition-row"><span>Variable Bill (TOTAL − FC)</span><strong>${money(variableBill)}</strong></div><div class="composition-row composition-total"><span>Total Bill Payable</span><strong>${money(calc.total)}</strong></div></div>
    </section>
    <section class="insight-section"><div class="insight-section-heading"><span class="eyebrow">SECTION E</span><h3>Bill distribution</h3></div>
      <div class="distribution-bar" role="img" aria-label="First Floor and Ground Floor payable distribution"><span class="distribution-first" style="width:${calc.total ? Math.max(0, first.payable / calc.total * 100) : 0}%"></span><span class="distribution-ground" style="width:${calc.total ? Math.max(0, ground.payable / calc.total * 100) : 0}%"></span></div>
      <div class="distribution-legend"><span class="first-legend">First Floor · ${money(first.payable)}</span><span class="ground-legend">Ground Floor · ${money(ground.payable)}</span></div>
      <div class="insight-metric-grid"><div><span>Fixed share per floor</span><strong>${money(calc.fixedShareEach)}</strong></div><div><span>First Floor variable share</span><strong>${money(first.variable)}</strong></div><div><span>Ground Floor variable share</span><strong>${money(ground.variable)}</strong></div></div>
    </section>
    <section class="insight-section"><div class="insight-section-heading"><span class="eyebrow">SECTION F</span><h3>Bill allocation reconciliation</h3></div>
      <div class="reconciliation-status ${reconciled ? 'is-reconciled' : 'not-reconciled'}">${reconciled ? 'Allocation reconciled' : 'Allocation does not reconcile'}</div>
      <div class="insight-metric-grid"><div><span>First Floor payable</span><strong>${money(first.payable)}</strong></div><div><span>Ground Floor payable</span><strong>${money(ground.payable)}</strong></div><div><span>Combined payable</span><strong>${money(combined)}</strong></div><div><span>Difference from total bill</span><strong>${money(allocationDifference)}</strong></div></div>
    </section>`;

}

// --------------------------------------------------
// Report generation
// --------------------------------------------------

function openReportModal() {
  if (!state.lastCalc || state.lastCalc.mode !== 'split') {
    alert('Please calculate the bill before generating a report.');
    return;
  }

  getElement('calendarModal').classList.remove('hidden');
}

function confirmReport() {
  try {
    const monthValue = getElement('billingMonthInput').value;
    const dateValue = getElement('issueDateInput').value;

    if (!monthValue || !dateValue) {
      throw new Error(
        'Please select both Billing Month/Year and Report Date.'
      );
    }

    if (!state.lastCalc || state.lastCalc.mode !== 'split') {
      throw new Error('PDF reports are available for bill-split calculations only.');
    }

    const metadata = buildReportMetadata(
      monthValue,
      dateValue
    );

    state.reportFilename = metadata.filename;

    getElement('repPeriodText').textContent =
      `Billing Period: ${metadata.billingLabel}`;

    getElement('repDateText').textContent =
      metadata.formattedIssueDate;

    getElement('repTablesContainer').innerHTML =
      buildReportTablesHTML(state.lastCalc);

    getElement('repChartImg').src = getPrimaryChartImage(getElement('primaryChart'));
    const secondChartImage = getElement('repChartImgSecondary');
    const secondaryCanvas = getElement('secondaryChart');
    if (state.lastCalc.mode === 'split') {
      secondChartImage.src = getSecondaryChartImage(secondaryCanvas);
      secondChartImage.closest('.report-chart-panel').classList.remove('hidden');
    } else {
      secondChartImage.removeAttribute('src');
      secondChartImage.closest('.report-chart-panel').classList.add('hidden');
    }

    getElement('calendarModal').classList.add('hidden');

    state.reportGenerated = true;
    getElement('navReport').disabled = false;

    showView('view-report');

  } catch (error) {
    alert(error.message);
  }
}

async function downloadReport() {
  try {
    await exportReportPDF(getElement('reportCaptureArea'), state.reportFilename, false);
  } catch (error) {
    alert(`Report download failed: ${error.message}`);
  }
}

async function shareReport() {
  try {
    await exportReportPDF(getElement('reportCaptureArea'), state.reportFilename, true);
  } catch (error) {
    alert(`Report sharing failed: ${error.message}`);
  }
}

// --------------------------------------------------
// Initialization
// --------------------------------------------------

document.addEventListener('DOMContentLoaded', () => {
  // Use local date, not UTC.
  const localDate = getLocalDateParts();

  getElement('billingMonthInput').value = localDate.month;
  getElement('issueDateInput').value = localDate.date;

  ['in_total', 'in_split_others'].forEach(id => {
    getElement(id).addEventListener('input', updateBeforeDeductionPreview);
  });
  updateBeforeDeductionPreview();

  // Navigation.
  document.querySelectorAll('.nav-btn').forEach(button => {
    button.addEventListener('click', () => {
      if (!button.disabled) {
        showView(button.dataset.view);
      }
    });
  });

  // Single entry-mode selector. Automatic is the default on every fresh load.
  getElement('entryModeSelect').addEventListener('change', event => {
    setEntryMode(event.target.value);
  });

  getElement('btnProceedManual').addEventListener('click', () => {
    getElement('navCalc').disabled = false;

    applyModeConstraints();

    showView('view-calc');
  });

  getElement('btnResetCalc').addEventListener('click', () => {
    clearTempSessionData();

    setEntryMode('auto');

    showView('view-source');
  });

  // OCR upload.
  getElement('billImageInput').addEventListener(
    'change',
    handleBillUpload
  );

  // OCR review actions.
  getElement('btnVerifyYes').addEventListener('click', approveExtractedData);

  getElement('btnVerifyNo').addEventListener('click', () => {
    // Rejecting OCR starts a clean Manual session. The user must explicitly
    // continue from the Manual intro before Calculator unlocks.
    setEntryMode('manual');
  });

  OCR_REVIEW_FIELDS.map(field => field.id).forEach(id => {
    getElement(id).addEventListener('input', event => {
      const input = event.currentTarget;
      input.classList.add('user-edited');
      input.classList.remove('confidence-low', 'confidence-midlow', 'confidence-midhigh', 'confidence-high');
      updateOCRValidations();
    });
  });

  // Calculator mode.
  getElement('calcModeSelect').addEventListener(
    'change',
    applyModeConstraints
  );

  getElement('selectedFloor').addEventListener(
    'change',
    updateFloorLabelsAndUnits
  );

  // Submeter entry mode: reading difference or direct consumption.
  const syncSubmeterMode = () => {
    const readingMode = getElement('submeterEntryMode').value === 'readings';
    getElement('readingEntryFields').classList.toggle('hidden', !readingMode);
    getElement('selectedHouseUnits').readOnly = readingMode;
    getElement('selectedHouseUnits').placeholder = '';
    if (!readingMode) {
      getElement('subPrev').value = '';
      getElement('subCurr').value = '';
      getElement('selectedHouseUnits').value = '';
    } else {
      const previous = readNumber('subPrev');
      const current = readNumber('subCurr');
      getElement('selectedHouseUnits').value = previous !== null && current !== null && current >= previous ? current - previous : '';
    }
    updateFloorLabelsAndUnits();
  };
  getElement('submeterEntryMode').addEventListener('change', syncSubmeterMode);
  syncSubmeterMode();
  ['subPrev', 'subCurr'].forEach(id => {
    getElement(id).addEventListener('input', () => {
      const previous = readNumber('subPrev');
      const current = readNumber('subCurr');
      getElement('selectedHouseUnits').value =
        previous !== null && current !== null && current >= previous ? current - previous : '';
      updateFloorLabelsAndUnits();
    });
  });

  ['selectedHouseUnits', 'in_units'].forEach(id => {
    getElement(id).addEventListener(
      'input',
      updateFloorLabelsAndUnits
    );
  });

  // Live tax calculator: any two values derive the third.
  ['in_ec', 'in_tax_amount', 'in_tax_pct'].forEach(id => {
    getElement(id).addEventListener('input', () => updateLiveTaxCalculation(id));
  });
  document.querySelectorAll('[data-tax-output]').forEach(button => {
    button.addEventListener('click', () => selectTaxOutput(button.dataset.taxOutput));
  });

  // Enter dismisses the mobile keyboard in direct-units entry mode.
  // It does not move focus to or activate the Calculate button.
  getElement('selectedHouseUnits').addEventListener('keydown', event => {
    if (event.key !== 'Enter' || getElement('submeterEntryMode').value !== 'direct') {
      return;
    }

    event.preventDefault();
    getElement('selectedHouseUnits').blur();
  });

  // Enter in the final Net Cons field dismisses the keyboard without
  // submitting or triggering any other action.
  getElement('ocr_netCons').addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    getElement('ocr_netCons').blur();
  });

  // Calculate.
  getElement('btnCalculate').addEventListener(
    'click',
    calculateBill
  );

  // Report modal.
  getElement('btnOpenReportModal').addEventListener(
    'click',
    openReportModal
  );

  getElement('btnCancelModal').addEventListener('click', () => {
    getElement('calendarModal').classList.add('hidden');
  });

  getElement('btnConfirmReport').addEventListener(
    'click',
    confirmReport
  );

  // Report export.
  getElement('btnDownloadReport').addEventListener(
    'click',
    downloadReport
  );

  getElement('btnShareReport').addEventListener(
    'click',
    shareReport
  );


  // This card reports model readiness only. Scan-stage/provider updates live
  // beside the progress bar and never change the model-ready/error styling.
  const wasReadyInTab = sessionStorage.getItem('unitshare_ocr_model_ready') === '1';
  getElement('modelStatusText').textContent = wasReadyInTab
    ? 'Reinitializing PP-OCRv6 Tiny for this browser tab…'
    : 'Preparing PP-OCRv6 Tiny for this browser tab.';
  warmupPaddleOCR().then(() => {
    sessionStorage.setItem('unitshare_ocr_model_ready', '1');
    const card = getElement('modelStatusCard');
    card.classList.remove('model-error');
    card.classList.add('model-ready');
    getElement('modelStatusTitle').textContent = 'PaddleOCR model ready';
    getElement('modelStatusText').textContent = 'PP-OCRv6 Tiny · Engine initialized for this page. Ready to scan.';
    getElement('modelStatusTag').textContent = 'READY';
    getElement('ocrPoweredTag').classList.add('ocr-model-ready');
  }).catch(error => {
    getElement('modelStatusTitle').textContent = 'OCR model could not load';
    getElement('modelStatusText').textContent = error.message || 'Neither GPU nor CPU/WASM model could initialize. Check your connection and refresh.';
    getElement('modelStatusTag').textContent = 'OFFLINE';
    getElement('modelStatusCard').classList.remove('model-ready');
    getElement('modelStatusCard').classList.add('model-error');
    getElement('ocrPoweredTag').classList.remove('ocr-model-ready');
  });

  // Original uploaded image viewer: wheel zoom + pointer drag.
  const zoomModal = getElement('billZoomModal');
  const zoomImage = getElement('zoomBillImage');
  const zoomViewport = getElement('zoomViewport');
  const applyZoom = () => { zoomImage.style.transform = `translate(${state.zoomX}px, ${state.zoomY}px) scale(${state.zoomScale})`; };
  const resetZoom = () => { state.zoomScale = 1; state.zoomX = 0; state.zoomY = 0; applyZoom(); };
  const openZoom = () => { if (!state.previewUrl) return; zoomImage.src = state.previewUrl; resetZoom(); zoomModal.classList.remove('hidden'); };
  getElement('openBillZoom').addEventListener('click', openZoom);
  getElement('closeBillZoom').addEventListener('click', () => zoomModal.classList.add('hidden'));
  getElement('zoomIn').addEventListener('click', () => { state.zoomScale = Math.min(5, state.zoomScale + .25); applyZoom(); });
  getElement('zoomOut').addEventListener('click', () => { state.zoomScale = Math.max(1, state.zoomScale - .25); if (state.zoomScale === 1) { state.zoomX = 0; state.zoomY = 0; } applyZoom(); });
  getElement('zoomReset').addEventListener('click', resetZoom);
  zoomViewport.addEventListener('wheel', event => { event.preventDefault(); state.zoomScale = Math.max(1, Math.min(5, state.zoomScale + (event.deltaY < 0 ? .15 : -.15))); applyZoom(); }, { passive: false });
  zoomImage.addEventListener('pointerdown', event => { state.zoomDragging = true; state.zoomStartX = event.clientX - state.zoomX; state.zoomStartY = event.clientY - state.zoomY; zoomImage.setPointerCapture(event.pointerId); });
  zoomImage.addEventListener('pointermove', event => { if (!state.zoomDragging || state.zoomScale <= 1) return; state.zoomX = event.clientX - state.zoomStartX; state.zoomY = event.clientY - state.zoomStartY; applyZoom(); });
  ['pointerup','pointercancel'].forEach(name => zoomImage.addEventListener(name, () => { state.zoomDragging = false; }));
  zoomModal.addEventListener('click', event => { if (event.target === zoomModal) zoomModal.classList.add('hidden'); });

  // Initial state.
  setEntryMode('auto');
  applyModeConstraints();
});