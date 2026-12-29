let primaryChart = null;
let secondaryChart = null;

const INR = value => `₹${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const FLOOR_COLORS = {
  First_Floor: { strong: '#3268d8', soft: '#9bb8f2' },
  GND_Floor: { strong: '#168766', soft: '#83cbb4' }
};
const floorName = value => String(value || '').replaceAll('_', ' ');

function chartBase() {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 350, easing: 'easeOutQuart' },
    plugins: {
      legend: { position: 'bottom', labels: { usePointStyle: true, pointStyle: 'circle', padding: 14, color: '#334155', font: { family: 'Noto Sans, sans-serif', size: 11, weight: '600' } } },
      tooltip: { backgroundColor: '#142238', titleColor: '#fff', bodyColor: '#edf3ff', padding: 12, cornerRadius: 9 }
    }
  };
}
function destroyCharts() {
  primaryChart?.destroy(); secondaryChart?.destroy();
  primaryChart = null; secondaryChart = null;
}

export function clearCharts() {
  destroyCharts();
}

export function renderCharts(calc, primaryCanvas, secondaryCanvas, secondaryWrapper) {
  if (!window.Chart) throw new Error('Chart.js library failed to load. Please check your internet connection.');
  if (!calc || !primaryCanvas || !secondaryCanvas || !secondaryWrapper) throw new Error('Chart rendering received invalid input.');
  destroyCharts();
  secondaryWrapper.classList.toggle('hidden', calc.mode === 'tax');

  if (calc.mode === 'tax') {
    primaryChart = new window.Chart(primaryCanvas.getContext('2d'), {
      type: 'doughnut',
      data: { labels: ['Energy charge (EC)', 'Tax amount'], datasets: [{ data: [calc.ec, calc.taxAmount], backgroundColor: ['#3268d8', '#e59a32'], borderColor: '#fff', borderWidth: 4, hoverOffset: 5 }] },
      options: { ...chartBase(), cutout: '68%', plugins: { ...chartBase().plugins, title: { display: true, text: 'Energy charge and tax', color: '#172b4d', font: { family: 'Noto Sans', size: 15, weight: '700' } }, tooltip: { ...chartBase().plugins.tooltip, callbacks: { label: ctx => `${ctx.label}: ${INR(ctx.raw)}` } } } }
    });
    return;
  }

  const floors = [calc.selectedFloor, calc.inferredFloor];
  const unitsByFloor = floor => floor === calc.selectedFloor ? calc.selectedUnits : calc.inferredUnits;
  const variableByFloor = floor => floor === calc.selectedFloor ? calc.selectedVariable : calc.inferredVariable;
  const datasets = [
    { label: 'First Floor · Fixed charge', data: floors.map(f => f === 'First_Floor' ? calc.fixedShareEach : 0), backgroundColor: FLOOR_COLORS.First_Floor.soft, stack: 'payable', borderRadius: 5, borderSkipped: false },
    { label: 'First Floor · Usage', data: floors.map(f => f === 'First_Floor' ? variableByFloor(f) : 0), backgroundColor: FLOOR_COLORS.First_Floor.strong, stack: 'payable', borderRadius: 5, borderSkipped: false },
    { label: 'Ground Floor · Fixed charge', data: floors.map(f => f === 'GND_Floor' ? calc.fixedShareEach : 0), backgroundColor: FLOOR_COLORS.GND_Floor.soft, stack: 'payable', borderRadius: 5, borderSkipped: false },
    { label: 'Ground Floor · Usage', data: floors.map(f => f === 'GND_Floor' ? variableByFloor(f) : 0), backgroundColor: FLOOR_COLORS.GND_Floor.strong, stack: 'payable', borderRadius: 5, borderSkipped: false }
  ];
  primaryChart = new window.Chart(primaryCanvas.getContext('2d'), {
    type: 'bar',
    data: { labels: floors.map(floorName), datasets },
    options: {
      ...chartBase(), indexAxis: 'y',
      scales: {
        x: { stacked: true, beginAtZero: true, grid: { color: '#edf1f6' }, ticks: { color: '#526176', minRotation: 45, maxRotation: 45, callback: value => INR(value) } },
        y: { stacked: true, grid: { display: false }, ticks: { color: '#25364d', font: { weight: '700', size: 12 } } }
      },
      plugins: { ...chartBase().plugins, title: { display: true, text: 'Payable amount by floor', color: '#172b4d', font: { family: 'Noto Sans', size: 15, weight: '700' } }, tooltip: { ...chartBase().plugins.tooltip, callbacks: { label: ctx => `${ctx.dataset.label}: ${INR(ctx.raw)}`, footer: items => `Total: ${INR(items.reduce((sum, item) => sum + item.raw, 0))}` } } }
    }
  });

  secondaryChart = new window.Chart(secondaryCanvas.getContext('2d'), {
    type: 'doughnut',
    data: { labels: [`${floorName(calc.selectedFloor)} · ${calc.selectedUnits} units`, `${floorName(calc.inferredFloor)} · ${calc.inferredUnits} units`], datasets: [{ data: [calc.selectedUnits, calc.inferredUnits], backgroundColor: [FLOOR_COLORS[calc.selectedFloor]?.strong || FLOOR_COLORS.First_Floor.strong, FLOOR_COLORS[calc.inferredFloor]?.strong || FLOOR_COLORS.GND_Floor.strong], borderColor: '#fff', borderWidth: 4, hoverOffset: 5 }] },
    options: { ...chartBase(), cutout: '58%', plugins: { ...chartBase().plugins, title: { display: true, text: 'Unit consumption share', color: '#172b4d', font: { family: 'Noto Sans', size: 15, weight: '700' } }, tooltip: { ...chartBase().plugins.tooltip, callbacks: { label: ctx => `${ctx.label}: ${Number(ctx.raw).toLocaleString('en-IN')} units` } } } }
  });
}

export function getPrimaryChartImage(canvas) {
  if (!canvas) throw new Error('Primary chart canvas is unavailable.');
  if (!primaryChart || primaryChart.config.type !== 'bar') {
    return canvas.toDataURL('image/png');
  }

  // The phone's narrow live chart lets Chart.js keep numeric x-axis labels
  // horizontal. Force the report snapshot to use the same 45-degree labels
  // that desktop layout naturally selects, then restore the live chart.
  const ticks = primaryChart.options.scales?.x?.ticks;
  if (!ticks) return canvas.toDataURL('image/png');
  const previousMin = ticks.minRotation;
  const previousMax = ticks.maxRotation;
  try {
    ticks.minRotation = 45;
    ticks.maxRotation = 45;
    primaryChart.update('none');
    return canvas.toDataURL('image/png');
  } finally {
    if (previousMin === undefined) delete ticks.minRotation;
    else ticks.minRotation = previousMin;
    if (previousMax === undefined) delete ticks.maxRotation;
    else ticks.maxRotation = previousMax;
    primaryChart.update('none');
  }
}
export function getSecondaryChartImage(canvas) {
  if (!canvas) throw new Error('Secondary chart canvas is unavailable.');
  return canvas.toDataURL('image/png');
}
