(() => {
  let chartCategory = null;
  let chartMode = null;

  // ---------- 初期化 ----------
  async function init() {
    await loadStats();
    await loadSettings();
    await loadEnv();
  }

  // ---------- 統計 ----------
  async function loadStats() {
    try {
      const res = await fetch('/api/admin/stats');
      const data = await res.json();

      // KPI
      setText('kpi-total-guests', data.totalGuests);
      setText('kpi-total-rooms', data.totalRooms);
      setText('kpi-active-rooms', data.activeRooms);
      setText('kpi-participants', data.totalParticipants);
      setText('kpi-reports', data.totalReports);
      setText('kpi-blocks', data.totalBlocks);
      setText('kpi-new-24h', data.newGuests24h);

      // グラフ: カテゴリ別
      const catLabels = data.roomsByCategory.map((r) => r.category || '(未設定)');
      const catData = data.roomsByCategory.map((r) => r.c);
      renderChart('chart-category', 'bar', catLabels, catData, 'カテゴリ別ルーム数');

      // グラフ: モード別
      const modeLabels = data.roomsByMode.map((r) => r.mode);
      const modeData = data.roomsByMode.map((r) => r.c);
      renderChart('chart-mode', 'doughnut', modeLabels, modeData, 'モード別ルーム数');
    } catch (err) {
      console.error('[admin] loadStats error:', err);
    }
  }

  function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  function renderChart(canvasId, type, labels, data, title) {
    const ctx = document.getElementById(canvasId).getContext('2d');
    if (chartCategory && canvasId === 'chart-category') chartCategory.destroy();
    if (chartMode && canvasId === 'chart-mode') chartMode.destroy();

    const config = {
      type,
      data: {
        labels,
        datasets: [
          {
            label: title,
            data,
            backgroundColor:
              type === 'doughnut'
                ? ['#4338ca', '#6366f1', '#9333ea', '#a855f7', '#c084fc']
                : ['#4338ca'],
            borderColor: '#ffffff',
            borderWidth: 2,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'bottom', labels: { font: { size: 11 } } },
          title: type === 'doughnut' ? undefined : { display: true, text: title, font: { size: 12 } },
        },
        scales: type === 'bar'
          ? {
              y: { beginAtZero: true, ticks: { stepSize: 1, font: { size: 11 } }, title: { display: true, text: 'ルーム数', font: { size: 11 } } },
              x: { ticks: { font: { size: 11 } } },
            }
          : undefined,
      },
    };

    if (type === 'bar') {
      chartCategory = new Chart(ctx, config);
    } else {
      chartMode = new Chart(ctx, config);
    }
  }

  // ---------- 設定値 ----------
  async function loadSettings() {
    try {
      const res = await fetch('/api/admin/settings');
      const settings = await res.json();
      renderSettings(settings);
    } catch (err) {
      console.error('[admin] loadSettings error:', err);
    }
  }

  function renderSettings(settings) {
    const container = document.getElementById('settings-list');
    container.innerHTML = '';

    const fields = [
      { key: 'max_participants_per_room', label: '1ルーム最大人数', type: 'number', min: 1, max: 20 },
      { key: 'rate_limit_per_ip_per_sec', label: 'レート制限（リクエスト/秒/IP）', type: 'number', min: 1, max: 1000 },
      { key: 'sqlite_busy_timeout_ms', label: 'SQL busy timeout (ms)', type: 'number', min: 1000, max: 60000 },
      { key: 'enable_room_consolidation', label: 'Rolling ルーム自動統合', type: 'select', options: ['true', 'false'] },
      { key: 'default_mic_state', label: 'デフォルトマイク状態', type: 'select', options: ['on', 'off'] },
    ];

    for (const f of fields) {
      const value = settings[f.key] !== undefined ? settings[f.key] : '';
      const row = document.createElement('div');
      row.className = 'admin-setting-row';

      let inputHtml = '';
      if (f.type === 'number') {
        inputHtml = `<input type="number" name="${f.key}" min="${f.min}" max="${f.max}" value="${escapeHtml(value)}" class="admin-setting-input input" />`;
      } else if (f.type === 'select') {
        const opts = f.options.map((o) => `<option value="${o}" ${o === value ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('');
        inputHtml = `<select name="${f.key}" class="admin-setting-input input">${opts}</select>`;
      }

      row.innerHTML = `
        <label class="admin-setting-label">${escapeHtml(f.label)}</label>
        ${inputHtml}
      `;
      container.appendChild(row);
    }
  }

  async function saveSettings() {
    const inputs = document.querySelectorAll('#settings-list input, #settings-list select');
    let success = true;
    for (const input of inputs) {
      try {
        await fetch('/api/admin/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: input.name, value: input.value }),
        });
      } catch (err) {
        success = false;
        console.error('[admin] save setting error:', err);
      }
    }
    const msg = document.getElementById('msg-settings');
    msg.textContent = success ? '保存しました' : '保存に失敗しました';
    msg.className = `text-xs ${success ? 'text-green-600' : 'text-red-600'} ml-2`;
    setTimeout(() => { msg.textContent = ''; }, 3000);
  }

  // ---------- 環境変数 ----------
  async function loadEnv() {
    try {
      const res = await fetch('/api/admin/env');
      const env = await res.json();
      renderEnv(env);
    } catch (err) {
      console.error('[admin] loadEnv error:', err);
    }
  }

  function renderEnv(env) {
    const container = document.getElementById('env-list');
    container.innerHTML = '';

    const fields = [
      { key: 'PORT', label: 'ポート番号', type: 'number' },
      { key: 'CORS_ORIGIN', label: 'CORS 許可オリジン', type: 'text' },
      { key: 'NODE_ENV', label: '実行環境', type: 'text' },
    ];

    for (const f of fields) {
      const value = env[f.key] !== undefined ? env[f.key] : '';
      const row = document.createElement('div');
      row.className = 'admin-setting-row';
      row.innerHTML = `
        <label class="admin-setting-label">${escapeHtml(f.label)} <span class="text-xs text-slate-400">(${escapeHtml(f.key)})</span></label>
        <input type="${f.type}" name="${f.key}" value="${escapeHtml(value)}" class="admin-setting-input input" />
      `;
      container.appendChild(row);
    }
  }

  async function saveEnv() {
    const inputs = document.querySelectorAll('#env-list input');
    const body = {};
    for (const input of inputs) {
      body[input.name] = input.value;
    }
    try {
      await fetch('/api/admin/env', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const msg = document.getElementById('msg-env');
      msg.textContent = '.env を保存しました。サーバーを再起動して適用してください。';
      msg.className = 'text-xs text-green-600 ml-2';
      setTimeout(() => { msg.textContent = ''; }, 5000);
    } catch (err) {
      console.error('[admin] save env error:', err);
      const msg = document.getElementById('msg-env');
      msg.textContent = '保存に失敗しました';
      msg.className = 'text-xs text-red-600 ml-2';
    }
  }

  // ---------- メンテナンス ----------
  async function clearEmptyRooms() {
    try {
      const res = await fetch('/api/admin/maintenance/clear-empty-rooms', { method: 'POST' });
      const data = await res.json();
      const msg = document.getElementById('msg-maintenance');
      msg.textContent = `空ルームを ${data.deleted} 個削除しました`;
      msg.className = 'text-xs text-green-600 ml-2';
      setTimeout(() => { msg.textContent = ''; }, 3000);
      await loadStats();
    } catch (err) {
      console.error('[admin] clear error:', err);
    }
  }

  // ---------- ユーティリティ ----------
  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str ?? '';
    return div.innerHTML;
  }

  // ---------- イベント ----------
  document.getElementById('btn-save-settings').addEventListener('click', saveSettings);
  document.getElementById('btn-save-env').addEventListener('click', saveEnv);
  document.getElementById('btn-clear-empty').addEventListener('click', clearEmptyRooms);

  // サイドナビ スクロール連動（簡易）
  document.querySelectorAll('.nav-link').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const target = document.querySelector(link.getAttribute('href'));
      if (target) target.scrollIntoView({ behavior: 'smooth' });
    });
  });

  init();
})();
