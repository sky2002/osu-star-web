const stamp = ms => {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};

// Cache the silhouette by pixel so playback only moves a composited dot.
// Window centres use playback time, including the right-aligned last window.
function paint(canvas, { rows, hardest }, duration) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const heights = new Float32Array(width).fill(.6);
  const samples = rows.filter(row => row[4]).map(row => row[2]);
  const max = Math.max(.01, ...samples);
  const base = .9 * Math.min(...samples);
  const y = i => height * (.85 - .72 * (rows[i][2] - base) / (max - base));
  const center = i => duration ? width * (rows[i][0] + rows[i][1]) / (2 * duration) : width / 2;
  const left = i => i === 0 ? 0 : (center(i - 1) + center(i)) / 2;
  const right = i => i === rows.length - 1 ? width : left(i + 1);
  const stroke = ctx.createLinearGradient(0, 0, width, 0);
  const fill = ctx.createLinearGradient(0, 0, 0, height);
  stroke.addColorStop(0, '#52d6c4');
  stroke.addColorStop(.42, '#7debd9');
  stroke.addColorStop(.7, '#9db9ff');
  stroke.addColorStop(1, '#bd9aff');
  fill.addColorStop(0, '#8be5ff94');
  fill.addColorStop(1, '#90aeff12');
  ctx.clearRect(0, 0, width, height);
  ctx.lineWidth = height * .09;
  ctx.lineJoin = 'round';
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i][4]) continue;
    if (rows[i][5]) {
      ctx.fillStyle = '#74829e';
      ctx.fillRect(left(i), y(i), right(i) - left(i), height - y(i));
      continue;
    }
    const start = left(i);
    let x = Math.floor(start);
    ctx.beginPath();
    ctx.moveTo(start, y(i));
    while (true) {
      const end = right(i);
      const next = i + 1;
      const last = !rows[next]?.[4] || rows[next][5];
      const x0 = center(i), x1 = last ? end : center(next);
      const y0 = y(i), y1 = last ? y0 : y(next);
      for (; x < x1; x++) {
        const f = Math.max(0, (x - x0) / (x1 - x0));
        const value = y0 + (y1 - y0) * f * f * (3 - 2 * f);
        heights[x] = value / height;
        ctx.lineTo(x, value);
      }
      if (last) break;
      i++;
    }
    ctx.strokeStyle = stroke;
    ctx.stroke();
    ctx.lineTo(right(i), height);
    ctx.lineTo(start, height);
    ctx.fillStyle = fill;
    ctx.fill();
  }
  // Keep the peak visible even on hour-long maps with subpixel windows.
  const peakX = center(hardest);
  ctx.fillStyle = '#ffd579';
  ctx.beginPath();
  ctx.arc(peakX, y(hardest), height * .13, 0, 2 * Math.PI);
  ctx.fill();
  return heights;
}

export function createCurve(doc = document) {
  const panel = doc.getElementById('curve'), bars = doc.getElementById('bars');
  const peak = doc.getElementById('peak'), head = doc.getElementById('playhead');
  let current, duration, heights;
  function move(ms) {
    head.hidden = !current || !Number.isFinite(ms) || !duration;
    if (head.hidden) return;
    const f = Math.min(1, Math.max(0, ms / duration));
    head.style.left = 100 * f + '%';
    head.style.top = Math.min(76, Math.max(22, 100 * heights[Math.round(f * (heights.length - 1))])) + '%';
  }
  function show(detail, ms, enabled = !!detail) {
    panel.hidden = peak.hidden = !detail;
    panel.parentElement.classList.toggle('with-curve', enabled);
    if (detail && detail !== current) {
      const row = detail.rows[detail.hardest];
      duration = detail.rows.at(-1)[1];
      heights = paint(bars, detail, duration);
      peak.textContent = '最难 ' + stamp(row[0]) + ' · ' + row[2].toFixed(2) + '★';
      peak.title = panel.title = '10 秒难度，首个音符起 ' + stamp(row[0]) + '–' + stamp(row[1]) + '，' + row[4] + ' 个音符';
      bars.setAttribute('aria-label', panel.title + '，' + row[2].toFixed(2) + ' 星');
    }
    current = detail;
    move(ms);
  }
  return { show, move };
}
