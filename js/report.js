export function buildReportMetadata(monthStr, dateStr) {
  if (!monthStr || !dateStr) throw new Error('Billing month and issue date are required.');
  const mm = /^(\d{4})-(\d{2})$/.exec(monthStr);
  const dd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!mm || !dd) throw new Error('Invalid billing month or issue date.');
  const [, year, month] = mm; const [, dy, dm, day] = dd;
  const date = new Date(Number(dy), Number(dm) - 1, Number(day));
  if (Number(month) < 1 || Number(month) > 12 || date.getFullYear() !== +dy || date.getMonth() !== +dm - 1 || date.getDate() !== +day) throw new Error('Please enter a valid billing month and issue date.');
  const monthName = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+month - 1];
  const formattedIssueDate = `${day}-${dm}-${dy}`;
  return { billingLabel: `${monthName} ${year}`, formattedIssueDate, filename: `UnitShare_Report_${monthName}-${year}_Dated-${formattedIssueDate}.pdf` };
}

const money = value => {
  if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) return '—';
  const n = Number(value), formatted = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0 ? `−₹${formatted}` : `₹${formatted}`;
};
const safe = value => String(value ?? '—').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const roundRupee = value => Math.round(Number(value));
const wholeMoney = value => `₹${Number(value).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const floorLabel = value => value === 'GND_Floor' ? 'Ground Floor' : value === 'First_Floor' ? 'First Floor' : safe(value);
const number = value => value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;

export function buildReportTablesHTML(c) {
  if (!c || c.mode !== 'split') throw new Error('PDF reports are available for bill-split calculations only.');

  const b = c.billDetails || {};
  const units = Number(c.units);
  const ec = number(b.ec);
  const tax = number(b.tax);
  const variableBill = Number(c.total) - Number(c.fc);
  // An omitted Others value is reported as zero without changing the bill input.
  const signedOthers = number(b.others) ?? 0;
  const reportTotal = number(c.total);
  const beforeDeduction = reportTotal === null ? null : reportTotal + Math.abs(signedOthers);
  const inferredTaxRate = tax !== null && ec !== null && ec > 0 ? tax / ec * 100 : null;
  const inferredEnergyPrice = ec !== null && units > 0 ? ec / units : null;
  const roundedSelected = roundRupee(c.selectedTotal), roundedInferred = roundRupee(c.inferredTotal);
  const selectedColor = c.selectedFloor === 'GND_Floor' ? 'ground' : 'first';
  const inferredColor = c.inferredFloor === 'GND_Floor' ? 'ground' : 'first';



  return `
    <section class="report-section report-summary-section"><h4>Split overview</h4><div class="report-kpis">
      <div><span>Total bill payable</span><b>${money(c.total)}</b></div>
      <div><span>Energy charge (EC)</span><b>${money(ec)}</b></div>
      <div><span>Fixed charge (FC)</span><b>${money(c.fc)}</b></div>
      <div><span>FAC</span><b>${money(b.fac)}</b></div>
      <div><span>Variable rate per unit</span><b>${money(c.netRatePerUnit)} / unit</b></div>
      <div><span>Variable bill</span><b>${money(variableBill)}</b></div>
      <div><span>Others</span><b>${money(signedOthers)}</b></div>
      <div><span>Amount before deduction / subsidy</span><b>${money(beforeDeduction)}</b></div>
    </div></section>

    <section class="report-section"><h4>Tax & unit price details</h4><div class="report-detail-grid">
      <article class="report-detail tax-detail"><h5>Tax details</h5>
        <div class="detail-line"><span>Tax amount</span><b>${money(tax)}</b></div>
        <div class="detail-line"><span>Inferred tax rate <small>(TAX ÷ EC × 100 · calculated, not printed)</small></span><b>${inferredTaxRate === null ? '—' : `${inferredTaxRate.toFixed(2)}%`}</b></div>
      </article>
      <article class="report-detail unit-detail"><h5>Unit price details</h5>
        <div class="detail-line"><span>Total units</span><b>${units.toLocaleString('en-IN')} units</b></div>
        <div class="detail-line"><span>Inferred energy price <small>(EC ÷ units)</small></span><b>${inferredEnergyPrice === null ? '—' : `${money(inferredEnergyPrice)} / unit`}</b></div>
      </article>
    </div></section>

    <section class="report-section"><h4>Floor-wise split result</h4><table class="floor-table"><thead><tr><th>Calculation</th><th class="${selectedColor}">${floorLabel(c.selectedFloor)}</th><th class="${inferredColor}">${floorLabel(c.inferredFloor)}</th></tr></thead><tbody>
      <tr><td>Consumption</td><td>${Number(c.selectedUnits).toLocaleString('en-IN')} units</td><td>${Number(c.inferredUnits).toLocaleString('en-IN')} units</td></tr>
      <tr><td>Fixed share</td><td>${money(c.fixedShareEach)}</td><td>${money(c.fixedShareEach)}</td></tr>
      <tr><td>Variable share</td><td>${money(c.selectedVariable)}</td><td>${money(c.inferredVariable)}</td></tr>
      <tr class="floor-total-row"><td>Exact payable</td><td>${money(c.selectedTotal)}</td><td>${money(c.inferredTotal)}</td></tr>
      <tr class="rounded-row"><td>Rounded payable</td><td>${wholeMoney(roundedSelected)}</td><td>${wholeMoney(roundedInferred)}</td></tr>
    </tbody></table></section>

    <section class="report-section formula-section"><h4>Bill split formula</h4><div class="formula-card formula-list">
      <div class="formula-step"><b>1. Variable bill</b><code>VARIABLE_BILL = TOTAL − FC</code></div>
      <div class="formula-step"><b>2. Variable rate per unit</b><code>VAR_RATE_PER_UNIT = VARIABLE_BILL ÷ TOTAL_UNITS</code></div>
      <div class="formula-step"><b>3. Fixed share per floor</b><code>FIXED_SHARE = FC ÷ 2</code></div>
      <div class="formula-step"><b>4. Floor payable amount</b><code>FLOOR_TOTAL = FIXED_SHARE + (FLOOR_UNITS × VAR_RATE_PER_UNIT)</code></div>
    </div><p>Each floor's exact amount is shown above. Rounded amounts use standard mathematical rounding to the nearest whole rupee.</p></section>
  `;
}

function downloadPdfBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function showPdfSharePrompt(file, filename) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'pdf-share-overlay';
    overlay.innerHTML = `
      <section class="pdf-share-dialog" role="dialog" aria-modal="true" aria-labelledby="pdfShareTitle">
        <h2 id="pdfShareTitle">Your PDF is ready</h2>
        <p>Tap below to open your phone's share sheet. You can then send the report through an available app.</p>
        <div class="pdf-share-actions">
          <button type="button" class="pdf-share-now">Open share sheet</button>
          <button type="button" class="pdf-share-download">Download instead</button>
        </div>
      </section>`;
    document.body.appendChild(overlay);

    const close = result => {
      overlay.remove();
      resolve(result);
    };

    overlay.querySelector('.pdf-share-now').addEventListener('click', async () => {
      // This call is deliberately made directly inside the second tap. Android
      // browsers require a live user activation for navigator.share().
      if (typeof navigator.share !== 'function') {
        downloadPdfBlob(file, filename);
        alert('This browser does not support sharing files. The PDF has been downloaded instead.');
        close('downloaded');
        return;
      }
      try {
        await navigator.share({
          title: 'UnitShare Bill Split Report',
          files: [file]
        });
        close('shared');
      } catch (error) {
        if (error?.name === 'AbortError') {
          close('cancelled');
          return;
        }
        console.warn('Native PDF sharing failed:', error);
        downloadPdfBlob(file, filename);
        alert('This browser or device could not share the PDF. The report has been downloaded instead.');
        close('downloaded');
      }
    }, { once: true });

    overlay.querySelector('.pdf-share-download').addEventListener('click', () => {
      downloadPdfBlob(file, filename);
      close('downloaded');
    }, { once: true });

    overlay.addEventListener('click', event => {
      if (event.target === overlay) close('dismissed');
    });
  });
}

export async function exportReportPDF(captureElement, filename, share = false) {
  if (!window.html2canvas) throw new Error('html2canvas failed to load.');
  if (!window.jspdf?.jsPDF) throw new Error('PDF library failed to load.');
  if (!captureElement || !filename) throw new Error('Report element or filename is missing.');

  await document.fonts?.ready;

  // Capture a fixed-width report clone. On a phone, the live report is narrow
  // and its responsive chart layout can produce a different raster aspect ratio.
  // A fixed canvas width gives desktop and mobile PDFs the same chart geometry.
  const captureClone = captureElement.cloneNode(true);
  captureClone.id = 'unitsharePdfCaptureClone';
  Object.assign(captureClone.style, {
    position: 'fixed',
    left: '-12000px',
    top: '0',
    width: '900px',
    minWidth: '900px',
    maxWidth: 'none',
    margin: '0',
    transform: 'none',
    boxSizing: 'border-box'
  });
  captureClone.style.padding = '34px';

  const detailGrid = captureClone.querySelector('.report-detail-grid');
  if (detailGrid) detailGrid.style.gridTemplateColumns = 'repeat(2,minmax(0,1fr))';
  const kpis = captureClone.querySelector('.report-kpis');
  if (kpis) kpis.style.gridTemplateColumns = 'repeat(4,minmax(0,1fr))';
  const chartGrid = captureClone.querySelector('.report-chart-grid');
  if (chartGrid) {
    chartGrid.style.gridTemplateColumns = 'repeat(2,minmax(0,1fr))';
    chartGrid.style.breakInside = 'avoid';
    chartGrid.style.pageBreakInside = 'avoid';
  }

  captureClone.querySelectorAll('.report-chart-panel').forEach(panel => {
    panel.style.breakInside = 'avoid';
    panel.style.pageBreakInside = 'avoid';
  });
  const reportImages = [...captureClone.querySelectorAll('.report-chart-panel img')];
  reportImages.forEach(image => {
    Object.assign(image.style, {
      display: 'block',
      width: '100%',
      height: 'auto',
      maxHeight: 'none',
      objectFit: 'contain',
      aspectRatio: 'auto'
    });
  });
  captureClone.querySelectorAll('.report-section, .report-detail, .formula-step, .floor-table').forEach(section => {
    section.style.breakInside = 'avoid';
    section.style.pageBreakInside = 'avoid';
  });

  document.body.appendChild(captureClone);
  let canvas;
  let cloneHeight = 1;
  let keepTogether = [];
  try {
    await Promise.all(reportImages.map(async image => {
      if (image.complete && image.naturalWidth > 0) return;
      if (typeof image.decode === 'function') {
        try { await image.decode(); } catch { /* Keep the report's image fallback. */ }
      }
    }));

    // Allow the off-screen fixed-width clone to complete layout before capture.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    canvas = await window.html2canvas(captureClone, {
      scale: 2,
      useCORS: true,
      backgroundColor: '#ffffff',
      logging: false,
      windowWidth: Math.max(window.innerWidth || 0, 1000),
      width: 900
    });
    cloneHeight = Math.max(captureClone.scrollHeight, 1);
    const cloneRect = captureClone.getBoundingClientRect();
    keepTogether = [...captureClone.querySelectorAll('.report-top, .report-section, .report-chart-grid')]
      .map(element => {
        const rect = element.getBoundingClientRect();
        const top = rect.top - cloneRect.top + captureClone.scrollTop;
        return { top: top * (canvas.height / cloneHeight), bottom: (rect.bottom - cloneRect.top + captureClone.scrollTop) * (canvas.height / cloneHeight) };
      })
      .filter(block => block.bottom > block.top)
      .sort((a, b) => a.top - b.top);
  } finally {
    captureClone.remove();
  }

  const { jsPDF } = window.jspdf;
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4', compress: true });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 30;
  const usableWidth = pageWidth - margin * 2;
  const usableHeight = pageHeight - margin * 2;
  const pxPerPt = canvas.width / usableWidth;
  const pagePixelHeight = Math.floor(usableHeight * pxPerPt);
  // Choose page boundaries before a block that would otherwise be cut. If a
  // single block is taller than a full page, it is the only case split through.
  const ranges = [];
  let startY = 0;
  while (startY < canvas.height) {
    const limit = Math.min(startY + pagePixelHeight, canvas.height);
    let endY = limit;
    if (limit < canvas.height) {
      const crossing = keepTogether.find(block => block.top < limit && block.bottom > limit);
      if (crossing && crossing.top > startY + 2) endY = Math.floor(crossing.top);
    }
    if (endY <= startY) endY = limit;
    ranges.push([Math.floor(startY), Math.floor(endY)]);
    startY = endY;
  }

  const pageCanvas = document.createElement('canvas');
  const ctx = pageCanvas.getContext('2d');
  pageCanvas.width = canvas.width;
  ranges.forEach(([fromY, toY], index) => {
    const sliceHeight = toY - fromY;
    pageCanvas.height = sliceHeight;
    ctx.clearRect(0, 0, pageCanvas.width, pageCanvas.height);
    ctx.drawImage(canvas, 0, fromY, canvas.width, sliceHeight, 0, 0, canvas.width, sliceHeight);
    if (index > 0) pdf.addPage();
    pdf.addImage(pageCanvas.toDataURL('image/jpeg', 0.95), 'JPEG', margin, margin, usableWidth, sliceHeight / pxPerPt, undefined, 'FAST');
  });

  const blob = pdf.output('blob');
  const file = new File([blob], filename, { type: 'application/pdf' });

  if (share) {
    if (typeof navigator.share === 'function') {
      await showPdfSharePrompt(file, filename);
    } else {
      downloadPdfBlob(blob, filename);
      alert('This browser does not provide native file sharing. The PDF has been downloaded instead.');
    }
    return;
  }

  downloadPdfBlob(blob, filename);
}
