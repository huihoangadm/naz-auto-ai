(() => {
  if (window.TD_AUTO_LOADED_V4) {
    console.log("NAZ Auto V4.0 đã được load rồi.");
    return;
  }
  window.TD_AUTO_LOADED_V4 = true;

  /* ---------- CONFIG (UI controllable) ---------- */
  const GRID_SIZE = 4;
  let TILE_PX = 147;
  let SEARCH_DEPTH = 3;
  let BASE_MOVE_INTERVAL_MS = 120;
  let RANDOMIZE_DELAY = true;
  let USE_INTERNAL_BOARD = true;
  const PANIC_MODES = { OFF: 0, SOFT: 1, HARD: 2 };

  // runtime stats
  const stats = {
    moves: 0,
    bestTile: 0,
    lastScoreEst: 0,
    history: [] // {move, heur, bestScore, empties, bestTile}
  };

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }

  function tryReadInternalBoard() {
    try {
      const candidates = [
        window.gameManager,
        window.GameManager,
        window.GridManager,
        window.gridManager,
        window.Game,
        window.game
      ];
      for (const g of candidates) {
        if (!g) continue;
        if (g.grid && g.grid.cells) {
          const b = Array.from({ length: GRID_SIZE }, () => Array(GRID_SIZE).fill(null));
          const cells = g.grid.cells.flat ? g.grid.cells.flat() : g.grid.cells;
          for (const r of cells) {
            if (!r) continue;
            if (r.tile && typeof r.tile.value !== 'undefined') {
              const x = r.x !== undefined ? r.x : (r.position && r.position.x);
              const y = r.y !== undefined ? r.y : (r.position && r.position.y);
              if (x != null && y != null) b[y][x] = r.tile.value;
            } else if (r.value) {
              const x = r.x, y = r.y;
              if (x != null && y != null) b[y][x] = r.value;
            }
          }
          if (b.flat().some(Boolean)) return b;
        }
        if (g.grid && g.grid.cellsByColumn) {
          const b = Array.from({ length: GRID_SIZE }, () => Array(GRID_SIZE).fill(null));
          const cols = g.grid.cellsByColumn;
          for (let c = 0; c < cols.length; c++) {
            for (let r = 0; r < cols[c].length; r++) {
              const cell = cols[c][r];
              if (cell && cell.value) b[r][c] = cell.value;
            }
          }
          if (b.flat().some(Boolean)) return b;
        }
      }
    } catch (e) {}
    return null;
  }

  function readBoardFromDOM() {
    try {
      const sample = document.querySelector('.tile');
      if (sample) {
        const left = sample.style.left || window.getComputedStyle(sample).left;
        const px = parseFloat((left || '').replace('px','')) || TILE_PX;
        if (px) TILE_PX = px;
      }
    } catch (e) {}

    const board = Array.from({ length: GRID_SIZE }, () => Array(GRID_SIZE).fill(null));
    const tiles = document.querySelectorAll(".grid .tile, .tile");
    tiles.forEach((t) => {
      try {
        const rectLeft = t.style.left || window.getComputedStyle(t).left || "0px";
        const rectTop = t.style.top || window.getComputedStyle(t).top || "0px";
        const left = parseFloat(rectLeft.replace("px", "")) || 0;
        const top = parseFloat(rectTop.replace("px", "")) || 0;
        const c = Math.round(left / TILE_PX);
        const r = Math.round(top / TILE_PX);
        const valText = t.textContent.trim();
        const val = parseInt(valText, 10);
        if (!isNaN(val) && r >= 0 && r < GRID_SIZE && c >= 0 && c < GRID_SIZE) {
          board[r][c] = val;
        }
      } catch (e) {}
    });
    return board;
  }

  function readBoard() {
    if (USE_INTERNAL_BOARD) {
      const b = tryReadInternalBoard();
      if (b) return b;
    }
    return readBoardFromDOM();
  }

  function cloneBoard(b) { return b.map(r => r.slice()); }
  function boardKey(b) { return b.flat().map(x => x||0).join(','); }
  function getEmptyCells(board) {
    const empties = [];
    for (let r=0;r<GRID_SIZE;r++) for (let c=0;c<GRID_SIZE;c++) if (!board[r][c]) empties.push([r,c]);
    return empties;
  }

  function slideRowValues(rowVals) {
    const arr = rowVals.filter(x => x !== null && x !== undefined);
    for (let i=0;i<arr.length-1;i++) {
      if (arr[i] === arr[i+1]) {
        arr[i] = arr[i]*2;
        arr.splice(i+1,1);
      }
    }
    while (arr.length < GRID_SIZE) arr.push(null);
    return arr;
  }

  function moveOn(board, dir) {
    const newB = cloneBoard(board);
    let moved = false;
    if (dir === "left" || dir === "right") {
      for (let r=0;r<GRID_SIZE;r++) {
        let row = newB[r].slice();
        if (dir === "right") row = row.slice().reverse();
        const newRow = slideRowValues(row);
        const finalRow = dir === "right" ? newRow.slice().reverse() : newRow;
        for (let c=0;c<GRID_SIZE;c++) {
          if (newB[r][c] !== finalRow[c]) moved = true;
          newB[r][c] = finalRow[c];
        }
      }
    } else {
      for (let c=0;c<GRID_SIZE;c++) {
        let col = [];
        for (let r=0;r<GRID_SIZE;r++) col.push(newB[r][c]);
        if (dir === "down") col = col.slice().reverse();
        const newCol = slideRowValues(col);
        const finalCol = dir === "down" ? newCol.slice().reverse() : newCol;
        for (let r=0;r<GRID_SIZE;r++) {
          if (newB[r][c] !== finalCol[r]) moved = true;
          newB[r][c] = finalCol[r];
        }
      }
    }
    return { board: newB, moved };
  }

  // improved weights (user can tweak in overlay)
  let WEIGHTS = [
    [32768, 16384, 8192, 4096],
    [512, 1024, 2048, 2048],
    [256, 128, 64, 32],
    [16, 8, 4, 2]
  ];

  // --- Advanced heuristic components ---
  function totalMaxTile(board) {
    return Math.max(...board.flat().filter(Boolean), 0);
  }

  function computeSmoothness(board) {
    // sum of log differences between neighbors (lower is smoother)
    let smooth = 0;
    for (let r=0;r<GRID_SIZE;r++) {
      for (let c=0;c<GRID_SIZE;c++) {
        const v = board[r][c] || 0;
        if (!v) continue;
        const vlog = Math.log2(v);
        const neighbors = [[r+1,c],[r,c+1],[r-1,c],[r,c-1]];
        neighbors.forEach(([nr,nc]) => {
          if (nr>=0 && nr<GRID_SIZE && nc>=0 && nc<GRID_SIZE) {
            const nv = board[nr][nc] || 0;
            if (nv) smooth += Math.abs(vlog - Math.log2(nv));
          }
        });
      }
    }
    return -smooth; // higher is better (negate)
  }

  function computeMonotonicity(board) {
    // measure how monotonic rows and columns are (higher is better)
    let mono = 0;
    // rows
    for (let r=0;r<GRID_SIZE;r++) {
      let inc = 0, dec = 0;
      for (let c=0;c<GRID_SIZE-1;c++) {
        const a = board[r][c] || 0, b = board[r][c+1] || 0;
        if (a > b) inc += Math.log2(a+1) - Math.log2(b+1);
        else dec += Math.log2(b+1) - Math.log2(a+1);
      }
      mono += Math.max(inc, dec) * -1; // smaller is better; negate to make larger better
    }
    // cols
    for (let c=0;c<GRID_SIZE;c++) {
      let inc = 0, dec = 0;
      for (let r=0;r<GRID_SIZE-1;r++) {
        const a = board[r][c] || 0, b = board[r+1][c] || 0;
        if (a > b) inc += Math.log2(a+1) - Math.log2(b+1);
        else dec += Math.log2(b+1) - Math.log2(a+1);
      }
      mono += Math.max(inc, dec) * -1;
    }
    return -mono; // higher is better
  }

  function mergePotential(board) {
    // count adjacent equal tiles (merge opportunities)
    let merges = 0;
    for (let r=0;r<GRID_SIZE;r++) {
      for (let c=0;c<GRID_SIZE;c++) {
        const v = board[r][c];
        if (!v) continue;
        const ns = [[r,c+1],[r+1,c],[r,c-1],[r-1,c]];
        ns.forEach(([nr,nc]) => {
          if (nr>=0 && nr<GRID_SIZE && nc>=0 && nc<GRID_SIZE) {
            if (board[nr][nc] === v) merges += 1;
          }
        });
      }
    }
    return merges; // higher better
  }

  function cornerPenalty(board, corner = 'bottom-right') {
    // reward when max tile is in target corner and monotonic around it
    const maxTile = totalMaxTile(board);
    // find coordinates of max tile
    let coords = null;
    for (let r=0;r<GRID_SIZE;r++) for (let c=0;c<GRID_SIZE;c++) if (board[r][c] === maxTile) coords = [r,c];
    if (!coords) return -1000;
    const [r,c] = coords;
    let target = [GRID_SIZE-1, GRID_SIZE-1];
    if (corner === 'top-left') target = [0,0];
    if (corner === 'top-right') target = [0, GRID_SIZE-1];
    if (corner === 'bottom-left') target = [GRID_SIZE-1, 0];
    const dist = Math.abs(r - target[0]) + Math.abs(c - target[1]);
    // reward inverse distance, prefer dist 0
    return (GRID_SIZE*2 - dist) * 500;
  }

  function emptiesPenalty(board) {
    return getEmptyCells(board).length * 2500;
  }

  function heuristic(board) {
    const empties = getEmptyCells(board).length;
    const maxTile = totalMaxTile(board);
    const weightSum = board.flat().reduce((s, v, i) => s + ((v||0) * (WEIGHTS[Math.floor(i/GRID_SIZE)] ? (WEIGHTS[Math.floor(i/GRID_SIZE)][i%GRID_SIZE] || 1) : 1)), 0);
    const smooth = computeSmoothness(board);
    const mono = computeMonotonicity(board);
    const merges = mergePotential(board);
    const corner = cornerPenalty(board, 'bottom-right');

    // combine with tuned weights
    const score = empties * 2400 + Math.log2(maxTile + 1) * 700 + weightSum * 0.012 + mono * 40 + smooth * 6 + merges * 350 + corner * 0.02;
    return score;
  }

  const MOVES = ["up","right","down","left"];
  const transposition = new Map();

  function expectimax(board, depth, isChance) {
    const empties = getEmptyCells(board);
    if (depth === 0 || empties.length === 0) return heuristic(board);
    const key = boardKey(board) + ':' + depth + ':' + (isChance?1:0);
    if (transposition.has(key)) return transposition.get(key);

    if (isChance) {
      const empt = empties;
      const SAMPLE_LIMIT = 6;
      let cellsToConsider = empt;
      if (empt.length > SAMPLE_LIMIT) {
        cellsToConsider = [];
        const idxs = new Set();
        while (idxs.size < SAMPLE_LIMIT) idxs.add(Math.floor(Math.random()*empt.length));
        for (const i of idxs) cellsToConsider.push(empt[i]);
      }
      let total = 0;
      for (let i=0;i<cellsToConsider.length;i++) {
        const [r,c] = cellsToConsider[i];
        const b2 = cloneBoard(board); b2[r][c]=2;
        const v2 = expectimax(b2, depth-1, false);
        const b4 = cloneBoard(board); b4[r][c]=4;
        const v4 = expectimax(b4, depth-1, false);
        const ev = 0.9*v2 + 0.1*v4;
        total += ev;
      }
      const result = total / cellsToConsider.length;
      transposition.set(key, result);
      return result;
    } else {
      let best = -Infinity;
      // dynamic move ordering: sort moves by immediate heuristic after move and empties
      const movesList = [];
      for (let m=0;m<MOVES.length;m++) {
        const mv = MOVES[m];
        const { board: nb, moved } = moveOn(board, mv);
        if (!moved) continue;
        const h = heuristic(nb);
        const e = getEmptyCells(nb).length;
        movesList.push({mv, nb, h, e});
      }
      // heuristic: prefer more empties then higher heuristic
      movesList.sort((a,b) => {
        if (b.e !== a.e) return b.e - a.e;
        return b.h - a.h;
      });

      for (const item of movesList) {
        const mv = item.mv;
        const { board: nb } = moveOn(board, mv);
        const val = expectimax(nb, depth-1, true);
        if (val > best) best = val;
      }
      if (best === -Infinity) best = heuristic(board);
      transposition.set(key, best);
      return best;
    }
  }

  function findBestMove(board, depth, panicMode = PANIC_MODES.OFF) {
    transposition.clear();
    let bestMove = null;
    let bestScore = -Infinity;

    // If panic mode active, prefer moves that create empties or move max tile closer to corner
    const maxTile = totalMaxTile(board);
    const maxCoords = (() => { for (let r=0;r<GRID_SIZE;r++) for (let c=0;c<GRID_SIZE;c++) if (board[r][c]===maxTile) return [r,c]; return null; })();
    const cornerTarget = [GRID_SIZE-1, GRID_SIZE-1];
    function distToCorner(coords){ if(!coords) return GRID_SIZE*2; return Math.abs(coords[0]-cornerTarget[0])+Math.abs(coords[1]-cornerTarget[1]); }

    for (let i=0;i<MOVES.length;i++) {
      const dir = MOVES[i];
      const { board: nb, moved } = moveOn(board, dir);
      if (!moved) continue;

      // quick panic evaluation
      if (panicMode !== PANIC_MODES.OFF) {
        const emptiesBefore = getEmptyCells(board).length;
        const emptiesAfter = getEmptyCells(nb).length;
        const maxCoordsAfter = (() => { for (let r=0;r<GRID_SIZE;r++) for (let c=0;c<GRID_SIZE;c++) if (nb[r][c]===maxTile) return [r,c]; return null; })();
        const distBefore = distToCorner(maxCoords);
        const distAfter = distToCorner(maxCoordsAfter);
        // prefer moves that increase empties or reduce dist
        if (emptiesAfter > emptiesBefore) {
          // quick accept if it also has decent heuristic
          const sc = expectimax(nb, depth-1, true);
          if (sc > bestScore) { bestScore = sc; bestMove = dir; }
          continue;
        }
        if (distAfter < distBefore) {
          const sc = expectimax(nb, depth-1, true);
          if (sc > bestScore) { bestScore = sc; bestMove = dir; }
          continue;
        }
      }

      const sc = expectimax(nb, depth-1, true);
      if (sc > bestScore) {
        bestScore = sc;
        bestMove = dir;
      }
    }

    return {bestMove, bestScore};
  }

  function sendKey(dir) {
    const keyMap = { left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown" };
    const key = keyMap[dir];
    if (!key) return;
    const ev = new KeyboardEvent("keydown", {
      key: key,
      code: key,
      keyCode: key === "ArrowLeft" ? 37 : key === "ArrowUp" ? 38 : key === "ArrowRight" ? 39 : 40,
      which: key === "ArrowLeft" ? 37 : key === "ArrowUp" ? 38 : key === "ArrowRight" ? 39 : 40,
      bubbles: true, cancelable: true
    });
    document.dispatchEvent(ev);
  }

  /* ----------------------------------------
        UI OVERLAY + CHART + TOGGLE BUTTON
     ---------------------------------------- */
  function makeOverlay() {
    const existing = document.getElementById("td-auto-v4");
    if (existing) return existing;

    const wrap = document.createElement("div");
    wrap.id = "td-auto-v4";
    wrap.style.position = "fixed";
    wrap.style.right = "12px";
    wrap.style.top = "60px";
    wrap.style.zIndex = 999999;
    wrap.style.background = "rgba(0,0,0,0.72)";
    wrap.style.color = "#fff";
    wrap.style.padding = "10px";
    wrap.style.borderRadius = "8px";
    wrap.style.minWidth = "280px";
    wrap.style.fontFamily = "Arial, sans-serif";

    wrap.innerHTML = `
      <div style="font-weight:700;margin-bottom:6px">NAZ AUTO V4.0</div>
      <div style="font-size:13px;margin-bottom:6px">Depth: <span id="td-depth-val">${SEARCH_DEPTH}</span></div>
      <input id="td-depth" type="range" min="2" max="7" value="${SEARCH_DEPTH}" style="width:100%"/>
      <div style="font-size:13px;margin-top:8px">Speed: <span id="td-speed-val">${BASE_MOVE_INTERVAL_MS} ms</span></div>
      <input id="td-speed" type="range" min="40" max="600" step="10" value="${BASE_MOVE_INTERVAL_MS}" style="width:100%"/>
      <div style="margin-top:8px"><label><input id="td-stealth" type="checkbox" ${RANDOMIZE_DELAY?'checked':''}/> Stealth (random delay)</label></div>
      <div style="margin-top:8px"><button id="td-start-btn" style="width:100%;padding:8px;border-radius:6px;border:none;background:#ff6b6b;color:#fff;font-weight:700">AUTO PLAY</button></div>
      <div style="margin-top:8px;font-size:13px">Next: <span id="td-next">-</span></div>
      <div style="font-size:12px;color:#ddd;margin-top:6px">Score est: <span id="td-score-est">-</span></div>
      <div style="font-size:12px;color:#ddd;margin-top:6px">Moves: <span id="td-moves">0</span> • Best: <span id="td-best">-</span></div>
      <div style="margin-top:8px;display:flex;gap:6px"><button id="td-reset-stats" style="flex:1;padding:6px;border-radius:6px;border:none;background:#444;color:#fff">Reset</button><button id="td-export" style="flex:1;padding:6px;border-radius:6px;border:none;background:#333;color:#fff">Export CSV</button></div>
      <div style="margin-top:8px"><label><input id="td-toggle-chart" type="checkbox" checked/> Show chart</label></div>
      <canvas id="td-chart" width="320" height="140" style="margin-top:8px;display:block;background:rgba(255,255,255,0.03);border-radius:6px"></canvas>
    `;

    document.body.appendChild(wrap);

    wrap.querySelector('#td-depth').addEventListener('input', e => {
      SEARCH_DEPTH = parseInt(e.target.value,10);
      wrap.querySelector('#td-depth-val').textContent = SEARCH_DEPTH;
    });

    wrap.querySelector('#td-speed').addEventListener('input', e => {
      BASE_MOVE_INTERVAL_MS = parseInt(e.target.value,10);
      wrap.querySelector('#td-speed-val').textContent = BASE_MOVE_INTERVAL_MS + ' ms';
    });

    wrap.querySelector('#td-stealth').addEventListener('change', e => {
      RANDOMIZE_DELAY = e.target.checked;
    });

    wrap.querySelector('#td-reset-stats').addEventListener('click', () => {
      stats.moves = 0; stats.bestTile = 0; stats.history = []; updateStatsUI(); resetChart();
    });

    wrap.querySelector('#td-export').addEventListener('click', () => {
      const csv = generateCSV();
      const blob = new Blob([csv], {type:'text/csv'});
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'naz_auto_stats.csv'; document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    });

    wrap.querySelector('#td-toggle-chart').addEventListener('change', (e) => {
      const on = e.target.checked;
      wrap.querySelector('#td-chart').style.display = on ? 'block' : 'none';
    });

    return wrap;
  }

  const overlay = makeOverlay();
  const startBtn = overlay.querySelector('#td-start-btn');
  const nextSpan = overlay.querySelector('#td-next');
  const scoreSpan = overlay.querySelector('#td-score-est');
  const movesSpan = overlay.querySelector('#td-moves');
  const bestSpan = overlay.querySelector('#td-best');

  /* ---------- load Chart.js if needed ---------- */
  async function ensureChartJs() {
    if (window.Chart) return;
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js';
      s.onload = () => setTimeout(resolve, 50);
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  let chart = null;
  const chartData = {labels: [], datasets: [{label:'Heuristic', data:[]},{label:'BestScore', data:[]} ] };

  function initChart() {
    const canvas = document.getElementById('td-chart');
    if (!canvas) return;
    try {
      if (!window.Chart) return;
      const ctx = canvas.getContext('2d');
      chart = new Chart(ctx, {
        type: 'line',
        data: chartData,
        options: { responsive: false, maintainAspectRatio: false, animation:false, plugins:{legend:{labels:{color:'#ddd'}}}, scales:{x:{ticks:{color:'#ddd'}}, y:{ticks:{color:'#ddd'}}}
      }
      });
    } catch (e) { console.warn('Chart init failed', e); }
  }

  function pushChartPoint(label, heur, best) {
    if (!chart) return;
    chart.data.labels.push(label);
    chart.data.datasets[0].data.push(heur);
    chart.data.datasets[1].data.push(best);
    // keep last 60
    if (chart.data.labels.length > 60) {
      chart.data.labels.shift(); chart.data.datasets.forEach(d=>d.data.shift());
    }
    chart.update('none');
  }

  function resetChart() {
    if (!chart) return;
    chart.data.labels = [];
    chart.data.datasets.forEach(d=>d.data=[]);
    chart.update('none');
  }

  function updateStatsUI() {
    movesSpan.textContent = stats.moves;
    bestSpan.textContent = stats.bestTile || '-';
    overlay.querySelector('#td-score-est').textContent = Math.round(stats.lastScoreEst || 0);
  }

  function generateCSV() {
    const rows = [['move','heuristic','bestScore','empties','bestTile','direction']];
    stats.history.forEach((h,i)=>rows.push([i+1,h.heur,h.bestScore,h.empties,h.bestTile,h.move]));
    return rows.map(r => r.join(',')).join('
');
  }

  /* ---------- Toggle button ---------- */
  const toggleBtn = document.createElement("button");
  toggleBtn.textContent = "⚙️";
  toggleBtn.style.position = "fixed";
  toggleBtn.style.right = "12px";
  toggleBtn.style.top = "24px";
  toggleBtn.style.zIndex = 999999;
  toggleBtn.style.background = "rgba(0,0,0,0.6)";
  toggleBtn.style.color = "#fff";
  toggleBtn.style.border = "none";
  toggleBtn.style.borderRadius = "6px";
  toggleBtn.style.padding = "6px";
  toggleBtn.style.cursor = "pointer";
  toggleBtn.onclick = () => {
    overlay.style.display = overlay.style.display === "none" ? "block" : "none";
  };
  document.body.appendChild(toggleBtn);

  /* ---------- Auto loop ---------- */
  let running = false;

  async function startAuto() {
    await ensureChartJs().catch(()=>{});
    initChart();
    running = true;
    startBtn.textContent = 'STOP AUTO';
    startBtn.style.background = '#4caf50';
    console.log('%cNAZ AUTO V4.0 START', 'color:lime;font-weight:700');

    while (running) {
      try {
        const board = readBoard();
        const nonEmpty = board.flat().filter(Boolean);
        if (!nonEmpty.length) {
          const startBtnDom = Array.from(document.querySelectorAll('button, a, div'))
            .find(el => /bắt đầu|start|chơi lại|play again|restart/i.test((el.textContent||'').trim()));
          if (startBtnDom) startBtnDom.click();
          await sleep(200);
          continue;
        }

        // adaptive depth: if few empties, increase depth for precision
        const empties = getEmptyCells(board).length;
        if (empties <= 2 && SEARCH_DEPTH < 7) SEARCH_DEPTH = Math.min(7, SEARCH_DEPTH+1);
        if (empties >= 6 && SEARCH_DEPTH > 3) SEARCH_DEPTH = Math.max(3, SEARCH_DEPTH-1);
        overlay.querySelector('#td-depth').value = SEARCH_DEPTH;
        overlay.querySelector('#td-depth-val').textContent = SEARCH_DEPTH;

        // detect panic mode
        let panicMode = PANIC_MODES.OFF;
        const maxTile = totalMaxTile(board);
        const emptBefore = empties;
        if (empties <= 1) panicMode = PANIC_MODES.HARD;
        else if (empties <= 2 || maxTile >= 2048 && empties <= 3) panicMode = PANIC_MODES.SOFT;

        const { bestMove, bestScore } = findBestMove(board, SEARCH_DEPTH, panicMode);
        if (!bestMove) {
          console.log('No move → restart');
          attemptRestart();
          stopAuto();
          break;
        }

        // update stats
        stats.moves++;
        stats.lastScoreEst = bestScore;
        stats.bestTile = Math.max(stats.bestTile, ...board.flat().filter(Boolean));
        stats.history.push({move:bestMove, heur: Math.round(heuristic(board)), bestScore: Math.round(bestScore), empties, bestTile: stats.bestTile});
        if (stats.history.length > 1000) stats.history.shift();

        nextSpan.textContent = bestMove + (panicMode === PANIC_MODES.HARD ? ' (PANIC!)' : panicMode === PANIC_MODES.SOFT ? ' (soft)' : '');
        overlay.querySelector('#td-score-est').textContent = Math.round(bestScore);
        updateStatsUI();

        // chart push
        pushChartPoint(stats.moves.toString(), Math.round(heuristic(board)), Math.round(bestScore));

        // keyboard send
        sendKey(bestMove);

        let delay = BASE_MOVE_INTERVAL_MS;
        if (RANDOMIZE_DELAY) {
          const jitter = Math.round(Math.random() * BASE_MOVE_INTERVAL_MS * 0.6);
          delay = Math.max(30, Math.round(BASE_MOVE_INTERVAL_MS * 0.7 + jitter));
        }
        await sleep(delay);

      } catch (e) {
        console.error('Auto error:', e);
        await sleep(300);
      }
    }
  }

  function stopAuto() {
    running = false;
    startBtn.textContent = 'AUTO PLAY';
    startBtn.style.background = '#ff6b6b';
    console.log('%cNAZ AUTO V4.0 STOP', 'color:orange;font-weight:700');
  }

  startBtn.addEventListener('click', () => {
    if (!running) startAuto(); else stopAuto();
  });

  function attemptRestart() {
    const labels = ['try again','play again','chơi lại','bắt đầu','start','restart'];
    const els = Array.from(document.querySelectorAll('button, a, div, span'));
    for (const el of els) {
      const text = (el.textContent || '').trim().toLowerCase();
      if (!text) continue;
      for (const l of labels) {
        if (text.includes(l)) {
          try { el.click(); return true; } catch(e){}
        }
      }
    }
    const ev = new KeyboardEvent('keydown',{key:'r',code:'KeyR',bubbles:true,cancelable:true});
    document.dispatchEvent(ev);
    return false;
  }

  // keyboard shortcuts: S start/stop, E export, R reset
  window.addEventListener('keydown', (e) => {
    if (e.key === 's' || e.key === 'S') {
      if (!running) startAuto(); else stopAuto();
    }
    if (e.key === 'e' || e.key === 'E') {
      overlay.querySelector('#td-export').click();
    }
    if (e.key === 'r' || e.key === 'R') {
      overlay.querySelector('#td-reset-stats').click();
    }
  });

  window.TD_STOP_AUTO_V4 = stopAuto;
  window.TD_START_AUTO_V4 = startAuto;

  // small warm-up: try to init chart if possible
  ensureChartJs().then(initChart).catch(()=>{});

  console.log('%cNAZ AUTO V4.0 loaded — heuristic + panic-mode added.', 'color:cyan;font-weight:700');
})();
