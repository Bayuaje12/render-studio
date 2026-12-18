/* Render Studio, pengendali render Remotion lewat GitHub Actions milik pengguna.
   Tidak ada backend perantara. Semua panggilan ditujukan langsung ke api.github.com.
   Token disimpan di localStorage browser ini. */

(() => {
  'use strict';

  const API = window.__RS_API__ || 'https://api.github.com';
  const RAW = window.__RS_RAW__ || 'https://raw.githubusercontent.com';
  const GH = 'https://github.com';
  const LS = {
    session: 'rs.session.v1',
    config: 'rs.config.v1',
    history: 'rs.history.v1',
  };
  const ENGINE_FILES = ['workflow.yml', 'package.json', 'package-lock.json', 'render.mjs', 'failsafe.mjs'];
  const AUDIO_EXTS = new Set(['wav', 'mp3', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'weba']);
  const ZIP_MAX = 50 * 1024 * 1024;
  const AUDIO_MAX = 25 * 1024 * 1024;
  const POLL_MS = 4000;
  const TERMINAL = new Set(['done', 'error', 'cancelled']);

  const $ = (id) => document.getElementById(id);
  const state = {
    token: null,
    user: null,
    repoName: 'render-engine',
    repo: null,
    repoState: 'idle',
    repoError: null,
    zip: null,
    audio: null,
    res: 1080,
    engine: null,
    active: null,
    busy: false,
    polling: false,
    pollTimer: null,
    history: [],
    historyState: 'idle',
    historyError: null,
    deleting: null,
  };

  function loadStore(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveStore(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* localStorage bisa penuh atau diblokir. Aplikasi tetap jalan di sesi ini. */
    }
  }

  function dropStore(key) {
    try {
      localStorage.removeItem(key);
    } catch {}
  }

  class ApiError extends Error {
    constructor(status, message, headers) {
      super(message || `Permintaan GitHub gagal (${status})`);
      this.status = status;
      this.headers = headers;
    }
  }

  async function api(path, options = {}) {
    const {method = 'GET', body = null, raw = false, noStore = false, timeoutMs = 45000} = options;
    const headers = {
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (body !== null) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(API + path, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
        cache: noStore ? 'no-store' : 'default',
        signal: controller.signal,
      });
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new ApiError(0, `Permintaan ke GitHub timeout setelah ${Math.round(timeoutMs / 1000)} detik. Periksa koneksi lalu coba lagi.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      let message = '';
      try {
        const data = await response.json();
        message = (data && data.message) || '';
      } catch {
        try {
          message = (await response.text()).slice(0, 240);
        } catch {}
      }
      throw new ApiError(response.status, message, response.headers);
    }
    if (response.status === 204) return null;
    return raw ? response : response.json();
  }

  async function rawText(path) {
    const response = await api(path, {raw: true, noStore: true});
    return response.text();
  }

  function hintFor(error, context = '') {
    if (!error) return 'Permintaan ke GitHub gagal. Coba lagi.';
    if (error.friendly) return error.friendly;
    const status = error.status;
    const message = String(error.message || '');
    if (status === 0 || /timeout/i.test(message)) return message;
    if (status === 401) {
      return 'Token tidak dikenali atau sudah kedaluwarsa. Buat token baru lalu sambungkan ulang.';
    }
    if (status === 403) {
      if (/rate limit|abuse/i.test(message)) {
        return 'Batas permintaan ke GitHub tercapai. Tunggu beberapa menit lalu coba lagi.';
      }
      if (context === 'workflow' || /workflow/i.test(message)) {
        return 'Token tidak punya izin Workflows. Untuk classic aktifkan scope workflow. Untuk fine-grained izinkan Workflows read/write pada repo mesin.';
      }
      if (/resource not accessible|forbidden/i.test(message)) {
        return 'Token tidak punya izin untuk aksi ini. Periksa izin Contents, Actions, dan Workflows pada repo mesin, atau scope repo dan workflow untuk token classic.';
      }
      return 'GitHub menolak permintaan karena izin token kurang. Periksa scope token.';
    }
    if (status === 404) {
      if (context === 'repo') {
        return 'Repo tidak ditemukan atau token belum diberi akses. Buat repo kosong bernama render-engine dulu, atau beri akses repo ke token.';
      }
      return 'File atau cabang job tidak ditemukan di repo mesin. Muat ulang riwayat untuk data terbaru.';
    }
    if (status === 422 && context === 'dispatch') {
      return 'GitHub menolak perintah render. Pastikan token punya izin Actions dan Workflows, dan workflow render.yml tersedia di branch job.';
    }
    if (status === 413 || /too large/i.test(message)) {
      return 'File terlalu besar untuk GitHub API. Coba ZIP yang lebih kecil.';
    }
    if (/failed to fetch|networkerror/i.test(message)) {
      return 'Tidak bisa terhubung ke GitHub. Periksa koneksi lalu coba lagi.';
    }
    return message.slice(0, 320) || 'Permintaan ke GitHub gagal. Coba lagi.';
  }

  function setText(node, value) {
    const text = String(value == null ? '' : value);
    if (node && node.textContent !== text) node.textContent = text;
  }

  function showError(node, message) {
    if (!node) return;
    node.textContent = message || '';
    node.hidden = !message;
  }

  function announce(message) {
    const node = $('srAnnounce');
    if (!node) return;
    node.textContent = '';
    requestAnimationFrame(() => {
      node.textContent = message;
    });
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '...';
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = n / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value.toLocaleString('id-ID', {maximumFractionDigits: 1})} ${units[unit]}`;
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function clock(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function eta(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return 'sedang dihitung';
    if (n < 60) return `sekitar ${Math.round(n)} dtk`;
    const m = Math.floor(n / 60);
    const s = Math.round(n % 60);
    return `sekitar ${m} mnt ${pad(s)} dtk`;
  }

  function secondsText(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return '...';
    if (n < 60) return `${Math.round(n * 10) / 10} dtk`;
    return `${Math.floor(n / 60)} mnt ${pad(Math.round(n % 60))} dtk`;
  }

  function dateText(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'waktu tidak tercatat';
    try {
      return d.toLocaleString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return d.toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  function capitalize(text) {
    const s = String(text || '');
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  }

  function base64FromBytes(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64FromText(text) {
    return base64FromBytes(new TextEncoder().encode(text));
  }

  async function base64FromFile(file) {
    return base64FromBytes(new Uint8Array(await file.arrayBuffer()));
  }

  function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    async function run() {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index], index);
      }
    }
    return Promise.all(Array.from({length: Math.min(limit, items.length)}, run)).then(() => results);
  }

  function actionsBranchUrl(owner, repo, branch) {
    return `${GH}/${owner}/${repo}/actions?query=branch%3A${encodeURIComponent(branch)}`;
  }

  function makeBranch() {
    return `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function branchTime(branch) {
    const parts = String(branch || '').split('-');
    const n = parts.length > 1 ? parseInt(parts[1], 36) : 0;
    return Number.isFinite(n) ? n : 0;
  }

  function extOf(name) {
    return String(name || '').split('.').pop().toLowerCase();
  }

  /* Sesi dan tampilan */

  function saveSession() {
    saveStore(LS.session, {
      token: state.token,
      user: state.user,
    });
  }

  function updateAccount() {
    setText($('accountLogin'), state.user ? `@${state.user.login}` : '@login');
    const avatar = $('avatarImg');
    if (state.user && state.user.avatar_url) {
      avatar.src = state.user.avatar_url;
      avatar.hidden = false;
      avatar.onerror = () => {
        avatar.hidden = true;
      };
    } else {
      avatar.hidden = true;
    }
  }

  function updateStrip() {
    setText($('stripAkun'), state.user ? `@${state.user.login}` : '...');
    const owner = state.user ? state.user.login : '';
    const link = $('stripRepo');
    if (state.repoState === 'ready' && state.repo) {
      setText(link, `${owner}/${state.repo.name}`);
    } else if (state.repoState === 'error') {
      setText(link, 'repo belum siap');
    } else {
      setText(link, 'menyiapkan...');
    }
    link.href = `${GH}/${owner}/${state.repoName}`;
    setText($('stripCabang'), state.historyState === 'ready' ? state.history.length : '...');
  }

  function showGate(notice, focusInput) {
    stopPolling();
    document.body.dataset.view = 'gate';
    $('gate').hidden = false;
    $('workspace').hidden = true;
    $('stripWrap').hidden = true;
    $('topActions').hidden = true;
    if (notice) showError($('gateError'), notice);
    if (focusInput) requestAnimationFrame(() => $('inputToken').focus());
  }

  function showWorkspace() {
    document.body.dataset.view = 'desk';
    $('gate').hidden = true;
    $('workspace').hidden = false;
    $('stripWrap').hidden = false;
    $('topActions').hidden = false;
    updateAccount();
    updateStrip();
  }

  function logout(notice, focusInput) {
    const session = loadStore(LS.session, null);
    if (session && session.user) {
      const cache = loadStore(LS.history, {});
      delete cache[`${session.user.login}/${state.repoName}`];
      saveStore(LS.history, cache);
    }
    dropStore(LS.session);
    state.token = null;
    state.user = null;
    state.repo = null;
    state.repoState = 'idle';
    state.history = [];
    state.historyState = 'idle';
    clearActiveVideo();
    state.active = null;
    clearFiles();
    if ($('dlgSetelan').open) $('dlgSetelan').close();
    showGate(notice, focusInput);
    updateMonitor();
  }

  async function connect(token) {
    const button = $('btnConnect');
    button.disabled = true;
    setText($('btnConnectText'), 'Memeriksa token...');
    showError($('gateError'), '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(API + '/user', {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        let message = '';
        try {
          message = ((await response.json()) || {}).message || '';
        } catch {}
        throw new ApiError(response.status, message, response.headers);
      }
      const user = await response.json();
      const scopesHeader = response.headers.get('x-oauth-scopes');
      if (scopesHeader !== null && scopesHeader.trim()) {
        const scopes = scopesHeader.split(',').map((s) => s.trim());
        if (!scopes.some((s) => s === 'repo' || s === 'repo:*')) {
          throw new Error('Token classic ini belum punya scope repo. Buat token baru dengan scope repo dan workflow.');
        }
        if (!scopes.includes('workflow')) {
          throw new Error('Token classic ini belum punya scope workflow. Buat token baru dengan scope repo dan workflow.');
        }
      }
      state.token = token;
      state.user = {login: user.login, avatar_url: user.avatar_url, name: user.name};
      saveSession();
      showWorkspace();
      showError($('gateError'), '');
      requestAnimationFrame(() => $('judulRender').focus());
      announce(`Terhubung sebagai ${state.user.login}.`);
      prepareRepo();
      loadHistoryCacheOnly();
    } catch (error) {
      const message = error && error.name === 'AbortError'
        ? 'GitHub tidak merespons dalam 30 detik. Periksa koneksi lalu coba lagi.'
        : error && error.status ? hintFor(error) : String(error.message || error);
      showError($('gateError'), message.slice(0, 400));
    } finally {
      clearTimeout(timer);
      button.disabled = false;
      setText($('btnConnectText'), 'Hubungkan GitHub');
    }
  }

  async function verifySession() {
    try {
      const user = await api('/user', {noStore: true});
      state.user = {login: user.login, avatar_url: user.avatar_url, name: user.name};
      saveSession();
      updateAccount();
      updateStrip();
      prepareRepo();
      loadHistoryCacheOnly();
    } catch (error) {
      if (error.status === 401) {
        logout('Token tidak lagi valid. Masukkan token GitHub baru.', true);
      } else {
        state.repoError = hintFor(error);
        updateStrip();
      }
    }
  }

  /* Repo mesin */

  async function prepareRepo() {
    if (!state.user) return;
    const owner = state.user.login;
    state.repo = null;
    state.repoState = 'checking';
    state.repoError = null;
    updateStrip();
    updateSubmit();
    try {
      let repo;
      try {
        repo = await api(`/repos/${owner}/${state.repoName}`);
      } catch (error) {
        if (error.status !== 404) throw error;
        try {
          repo = await api('/user/repos', {
            method: 'POST',
            body: {
              name: state.repoName,
              private: true,
              auto_init: true,
              description: 'Mesin render Render Studio dengan GitHub Actions.',
            },
          });
        } catch (createError) {
          const exists = createError.status === 422 || /already exists/i.test(createError.message || '');
          if (exists) {
            try {
              repo = await api(`/repos/${owner}/${state.repoName}`);
            } catch {
              const err = new Error('Repo dengan nama itu sudah ada, tetapi token tidak bisa mengaksesnya. Pilih nama lain di Setelan atau beri akses repo tersebut ke token.');
              err.friendly = err.message;
              throw err;
            }
          } else if (createError.status === 403 || createError.status === 404) {
            const err = new Error('Repo belum ada dan token tidak bisa membuatnya. Buat repo kosong bernama ' + state.repoName + ' dulu, lalu muat ulang. Untuk fine-grained tambahkan izin Administration read/write pada semua repo.');
            err.friendly = err.message;
            throw err;
          } else {
            throw createError;
          }
        }
      }
      state.repo = repo;
      state.repoState = 'ready';
      updateStrip();
      updateSubmit();
      await installWorkflowSoft(repo);
      await loadHistory();
    } catch (error) {
      state.repoState = 'error';
      state.repoError = hintFor(error, 'repo');
      updateStrip();
      updateSubmit();
      renderHistory();
      announce(state.repoError);
    }
  }

  async function loadEngine() {
    if (state.engine) return state.engine;
    const pairs = await Promise.all(
      ENGINE_FILES.map(async (name) => {
        const response = await fetch(`engine/${name}`, {cache: 'force-cache'});
        if (!response.ok) {
          throw new Error(`File engine/${name} tidak bisa dimuat. Pastikan folder engine ikut dipublikasikan bersama situs.`);
        }
        return [name, await response.text()];
      })
    );
    state.engine = Object.fromEntries(pairs);
    if (!/workflow_dispatch/.test(state.engine['workflow.yml'] || '')) {
      throw new Error('Template workflow tidak valid. Pastikan engine/workflow.yml ikut dipublikasikan bersama situs.');
    }
    return state.engine;
  }

  async function installWorkflowSoft(repo) {
    const owner = state.user.login;
    const path = `.github/workflows/render.yml`;
    const endpoint = `/repos/${owner}/${repo.name}/contents/${path}`;
    const branch = repo.default_branch || 'main';
    let existing = null;
    try {
      const response = await api(`${endpoint}?ref=${encodeURIComponent(branch)}`, {raw: true, noStore: true});
      existing = await response.text();
    } catch (error) {
      if (error.status !== 404) return;
    }
    try {
      const engine = await loadEngine();
      if (existing && existing.trim() === engine['workflow.yml'].trim()) return;
      const body = {
        message: existing ? 'Perbarui workflow Render Studio' : 'Pasang workflow Render Studio',
        content: base64FromText(engine['workflow.yml']),
        branch,
      };
      if (existing) {
        const info = await api(endpoint);
        if (info && info.sha) body.sha = info.sha;
      }
      await api(endpoint, {method: 'PUT', body});
    } catch {
      /* Memasang atau memperbarui workflow di branch utama opsional.
         Tiap branch job tetap membawa file ini sendiri. */
    }
  }

  /* Input file */

  function clearFiles() {
    state.zip = null;
    state.audio = null;
    renderFiles();
  }

  function renderFiles() {
    const zip = state.zip;
    $('dropEmpty').hidden = !!zip;
    $('zipCard').hidden = !zip;
    $('dropZone').dataset.empty = zip ? 'false' : 'true';
    $('dropZone').dataset.over = 'false';
    if (zip) {
      setText($('zipName'), zip.name);
      setText($('zipSize'), formatBytes(zip.size));
    }
    const audio = state.audio;
    $('audioEmpty').hidden = !!audio;
    $('audioCard').hidden = !audio;
    if (audio) {
      setText($('audioName'), audio.name);
      setText($('audioSize'), formatBytes(audio.size));
    }
    updateSubmit();
  }

  function setZip(file) {
    showError($('zipError'), '');
    if (!file) {
      state.zip = null;
      renderFiles();
      return;
    }
    if (!/\.zip$/i.test(file.name)) {
      showError($('zipError'), 'Pilih file yang berakhiran .zip.');
      return;
    }
    if (!file.size) {
      showError($('zipError'), 'File ZIP kosong. Pilih file lain.');
      return;
    }
    if (file.size > ZIP_MAX) {
      showError($('zipError'), 'ZIP lebih dari 50 MB. GitHub API mungkin menolak unggahan sebesar ini.');
      return;
    }
    state.zip = file;
    renderFiles();
  }

  function setAudio(file) {
    showError($('audioError'), '');
    if (!file) {
      state.audio = null;
      renderFiles();
      return;
    }
    const ext = extOf(file.name);
    if (!AUDIO_EXTS.has(ext)) {
      showError($('audioError'), 'Format audio tidak didukung. Pakai WAV, MP3, M4A, AAC, OGG, FLAC, atau Opus.');
      return;
    }
    if (!file.size) {
      showError($('audioError'), 'File audio kosong. Pilih file lain.');
      return;
    }
    if (file.size > AUDIO_MAX) {
      showError($('audioError'), 'Audio lebih dari 25 MB. Pilih file yang lebih kecil.');
      return;
    }
    state.audio = file;
    renderFiles();
  }

  function updateSubmit() {
    const busyNow = state.busy || (state.active && (state.active.phase === 'preparing' || state.active.phase === 'running'));
    const enabled = !!state.zip && !busyNow;
    $('btnRender').disabled = !enabled;
    let note;
    if (!state.zip) {
      note = 'Pilih file ZIP dulu untuk mengaktifkan tombol.';
    } else if (busyNow) {
      note = 'Render berjalan. Tunggu selesai atau batalkan untuk memulai job baru.';
    } else if (state.repoState === 'error') {
      note = 'Repo mesin belum siap. Klik mulai untuk mencoba lagi, atau buka Setelan.';
    } else {
      note = 'ZIP siap. Render berjalan di GitHub Actions repo kamu.';
    }
    setText($('submitNote'), note);
  }

  /* Monitor */

  function setLogLinks(url) {
    for (const id of ['monitorLogLink', 'resultLogLink', 'failLogLink']) {
      const link = $(id);
      link.hidden = !url;
      if (url) link.href = url;
    }
  }

  function setPanel(name) {
    const names = {idle: 'panelIdle', active: 'panelActive', done: 'panelDone', fail: 'panelFail'};
    for (const [key, id] of Object.entries(names)) $(id).hidden = key !== name;
  }

  function clearActiveVideo() {
    const video = $('videoHasil');
    if (state.active && state.active.objectUrl) URL.revokeObjectURL(state.active.objectUrl);
    video.removeAttribute('src');
    video.load();
  }

  function updateMonitor() {
    const a = state.active;
    const pill = $('statePill');
    const meter = $('meterBar');
    let phase = 'idle';
    let pillLabel = 'Siaga';
    let note = 'Siaga, belum ada job berjalan.';
    let panel = 'idle';

    if (!a) {
      setPanel('idle');
      setLogLinks('');
    } else if (a.phase === 'preparing') {
      phase = 'preparing';
      pillLabel = 'Menyiapkan';
      panel = 'active';
      note = 'Mengunggah project dan mesin render ke cabang job baru.';
    } else if (a.phase === 'running') {
      const statusState = a.status && a.status.state;
      phase = a.cancelRequested ? 'preparing' : statusState === 'queued' || !statusState ? 'queued' : statusState === 'working' ? 'working' : 'working';
      pillLabel = a.cancelRequested ? 'Membatalkan' : statusState === 'queued' || !statusState ? 'Antrean' : statusState === 'working' ? 'Berjalan' : 'Memeriksa';
      panel = 'active';
      note = `Job ${a.branch} di ${a.owner}/${a.repo}.`;
    } else if (a.phase === 'done') {
      phase = 'done';
      pillLabel = 'Selesai';
      panel = 'done';
      note = `Hasil tersimpan di cabang ${a.branch}.`;
    } else {
      phase = a.phase === 'cancelled' ? 'cancelled' : 'error';
      pillLabel = phase === 'cancelled' ? 'Dibatalkan' : 'Gagal';
      panel = 'fail';
      note = `Job ${a.branch} berhenti. Log workflow tersedia di GitHub.`;
    }

    $('monitor').dataset.state = phase;
    pill.dataset.state = phase;
    setText($('stateLabel'), pillLabel);
    setText($('monitorNote'), a && a.pollWarning && a.phase === 'running' ? `${note} Catatan: ${a.pollWarning}` : note);
    setPanel(panel);

    if (!a || panel === 'idle') {
      setLogLinks('');
      return;
    }

    if (panel === 'active') {
      const status = a.status || {};
      let stage = a.stage || status.stage || 'menyiapkan';
      if (a.cancelRequested) stage = 'membatalkan render';
      let percent = Math.round((Number(a.progress) || 0) * 100);
      let indeterminate = false;
      if (a.phase === 'running' && (!status.state || status.state === 'queued' || a.cancelRequested)) {
        indeterminate = true;
        percent = 0;
      } else if (a.phase === 'running' && status.state === 'working') {
        percent = Math.round(Math.min(1, Math.max(0, Number(status.progress) || 0)) * 100);
      }
      setText($('activeFile'), `${a.meta.name || 'project.zip'} · ${a.meta.res}p`);
      setText($('activeStage'), capitalize(stage));
      setText($('activePct'), String(percent));
      $('activePct').appendChild(Object.assign(document.createElement('span'), {textContent: '%'}));
      meter.dataset.indeterminate = indeterminate ? 'true' : 'false';
      meter.setAttribute('aria-valuenow', String(percent));
      $('meterFill').style.width = `${percent}%`;
      setText($('activeTarget'), `${a.meta.res}p`);
      setText($('activeFrames'), `${status.renderedFrames || 0} / ${status.totalFrames || 0}`);
      setText($('activeElapsed'), clock(status.elapsedSeconds || 0));
      setText($('activeEta'), a.cancelRequested ? 'dibatalkan' : status.etaSeconds ? eta(status.etaSeconds) : 'sedang dihitung');
      const canCancel = a.phase === 'running' && a.run && !a.cancelRequested && !TERMINAL.has(status.state);
      $('btnCancel').hidden = !canCancel;
      let hint = `Workflow di repo ${a.owner}/${a.repo}.`;
      if (a.cancelError) hint = a.cancelError;
      else if (a.cancelRequested) hint = 'Perintah batal sudah dikirim. Menunggu konfirmasi dari GitHub.';
      else if (a.stallWarning) hint = a.stallWarning;
      else if (a.pollWarning) hint = a.pollWarning;
      setText($('activeHint'), hint);
      setLogLinks(a.logUrl || '');
      return;
    }

    if (panel === 'done') {
      const status = a.status || {};
      const meta = a.meta || {};
      setText($('doneTitle'), 'Render selesai.');
      setText($('doneSub'), `${meta.name || 'project.zip'} · ${meta.res}p · ${a.branch}`);
      const facts = [
        ['Komposisi', status.id || meta.id || '...'],
        ['Ukuran video', meta.width && meta.height ? `${meta.width} × ${meta.height}` : `${meta.res}p`],
        ['Bingkai per detik', meta.fps || '...'],
        ['Durasi', secondsText(status.durationSeconds || meta.durationSeconds)],
        ['Frame', status.totalFrames || meta.durationInFrames || '...'],
        ['Waktu render', secondsText(status.renderSeconds)],
        ['Audio', status.audio || meta.audio || 'bawaan ZIP'],
        ['Ukuran MP4', formatBytes(status.sizeBytes || meta.sizeBytes)],
      ];
      const grid = $('resultGrid');
      grid.replaceChildren();
      for (const [key, value] of facts) {
        const dt = document.createElement('dt');
        const dd = document.createElement('dd');
        dt.textContent = key;
        dd.textContent = String(value);
        grid.append(dt, dd);
      }
      const warning = status.warning || (Number(status.sizeBytes) > 90 * 1024 * 1024
        ? 'MP4 besar. Kalau unduhan dari situs gagal, ambil file out.mp4 langsung dari branch job di GitHub.'
        : '');
      showError($('resultWarn'), warning || a.videoError || '');
      $('videoVeil').hidden = !!(a.videoReady || a.videoError);
      setText($('videoVeilText'), a.videoError || 'Menyiapkan video...');
      $('btnUnduh').disabled = !a.videoUrl;
      setText($('btnUnduhText'), 'Unduh MP4');
      setLogLinks(a.logUrl || '');
      return;
    }

    setText($('failTag'), a.phase === 'cancelled' ? 'DIBATALKAN' : 'GAGAL');
    setText($('failTitle'), a.failTitle || (a.phase === 'cancelled' ? 'Render dibatalkan.' : 'Render tidak selesai.'));
    setText($('failMsg'), a.failMessage || 'Periksa log workflow di GitHub untuk melihat penyebabnya.');
    const hasDetail = !!a.failDetail;
    $('failDetail').hidden = !hasDetail;
    if (hasDetail) setText($('failDetailText'), a.failDetail);
    setLogLinks(a.logUrl || '');
  }

  function failActive(title, message, detail) {
    stopPolling();
    const a = state.active;
    if (!a) {
      updateMonitor();
      return;
    }
    const kind = /batal/i.test(title) ? 'cancelled' : 'error';
    a.phase = kind;
    a.failTitle = title;
    a.failMessage = message;
    a.failDetail = detail || '';
    a.status = {...(a.status || {}), state: kind, stage: title};
    updateMonitor();
    upsertHistory(a);
    renderHistory();
    announce(`${title} ${message}`);
  }

  function resetMonitor() {
    stopPolling();
    clearActiveVideo();
    state.active = null;
    updateMonitor();
    updateSubmit();
    renderHistory();
  }

  /* Job render */

  function upsertHistory(a) {
    if (!a) return;
    const item = {
      branch: a.branch,
      meta: {...(a.meta || {})},
      status: {...(a.status || {state: 'queued'})},
      cachedAt: new Date().toISOString(),
    };
    const index = state.history.findIndex((h) => h.branch === a.branch);
    if (index >= 0) state.history[index] = item;
    else state.history.unshift(item);
    state.history.sort((x, y) => branchTime(y.branch) - branchTime(x.branch));
    saveHistoryCache(state.history);
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
    state.polling = false;
  }

  function startPolling() {
    stopPolling();
    pollNow();
    state.pollTimer = setInterval(pollNow, POLL_MS);
  }

  async function readStatus(a) {
    const text = await rawText(`/repos/${a.owner}/${a.repo}/contents/status.json?ref=${encodeURIComponent(a.branch)}`);
    return JSON.parse(text);
  }

  async function readRuns(a) {
    const data = await api(`/repos/${a.owner}/${a.repo}/actions/runs?event=workflow_dispatch&branch=${encodeURIComponent(a.branch)}&per_page=5`);
    return (data && data.workflow_runs) || [];
  }

  async function pollNow() {
    const a = state.active;
    if (!a || a.phase !== 'running' || state.polling) return;
    if (document.hidden && !TERMINAL.has(a.status && a.status.state)) return;
    state.polling = true;
    try {
      const [status, runs] = await Promise.all([
        readStatus(a).catch((error) => (error.status === 404 ? null : Promise.reject(error))),
        readRuns(a).catch(() => null),
      ]);
      if (state.active !== a || a.phase !== 'running') return;
      if (status) a.status = status;
      if (runs) {
        const run = runs.find((r) => r.head_branch === a.branch && r.event === 'workflow_dispatch') || runs[0] || null;
        if (run) {
          a.run = run;
          a.logUrl = run.html_url || a.logUrl;
        }
      }
      a.pollErrors = 0;
      a.pollWarning = null;
      const terminal = a.status && a.status.state;
      if (!terminal) {
        const now = Date.now();
        const updated = Date.parse((a.status && a.status.updatedAt) || '');
        const staleMs = Number.isFinite(updated) ? now - updated : 0;
        const sinceDispatch = a.dispatchedAt ? now - a.dispatchedAt : 0;
        if (a.dispatchedAt && sinceDispatch > 300000 && !a.run) {
          failActive(
            'Workflow tidak ditemukan.',
            'GitHub tidak menunjukkan run untuk cabang ini. Pastikan render.yml terpasang dengan benar dan token memiliki izin Workflows. Buka Setelan untuk memasang ulang workflow.'
          );
          return;
        }
        a.stallWarning = staleMs > 180000
          ? `Status tidak berubah selama ${Math.floor(staleMs / 60000)} menit. Buka log workflow atau batalkan job ini.`
          : null;
        if (staleMs > 900000) {
          failActive(
            'Status job mandek.',
            'Status di GitHub tidak berubah lebih dari 15 menit. Buka log workflow untuk melihat penyebabnya, lalu batalkan atau hapus cabang job.'
          );
          return;
        }
      } else {
        a.stallWarning = null;
      }
      if (terminal === 'done') {
        stopPolling();
        a.phase = 'done';
        a.stage = 'selesai';
        a.progress = 1;
        upsertHistory(a);
        renderHistory();
        await prepareVideo(a);
      } else if (terminal === 'error' || terminal === 'cancelled') {
        stopPolling();
        a.phase = terminal;
        if (terminal === 'error') {
          a.failTitle = 'Render gagal di mesin GitHub.';
          a.failMessage = (a.status && a.status.message) || 'Buka log workflow untuk detailnya.';
          a.failDetail = (a.status && a.status.detail) || '';
        } else {
          a.failTitle = 'Render dibatalkan.';
          a.failMessage = (a.status && a.status.message) || 'Job dihentikan sebelum selesai.';
        }
        upsertHistory(a);
        renderHistory();
        announce(a.failTitle);
      } else if (a.run && /^(failure|cancelled|timed_out)$/.test(a.run.conclusion || '')) {
        a.stuckCount = (a.stuckCount || 0) + 1;
        if (a.stuckCount >= 2 && !status) {
          failActive(
            a.run.conclusion === 'cancelled' ? 'Render dibatalkan.' : 'Workflow berhenti.',
            'GitHub mencatat workflow selesai, tetapi status.json belum berubah. Buka log workflow di GitHub untuk melihat penyebabnya.'
          );
          return;
        }
      } else {
        a.stuckCount = 0;
      }
      updateMonitor();
      updateSubmit();
    } catch (error) {
      a.pollErrors = (a.pollErrors || 0) + 1;
      a.pollWarning = hintFor(error);
      if (error.status === 401 || a.pollErrors >= 8) {
        failActive('Tidak bisa membaca status job.', a.pollWarning);
        return;
      }
      updateMonitor();
    } finally {
      state.polling = false;
    }
  }

  async function prepareVideo(a) {
    a.videoReady = false;
    a.videoError = null;
    updateMonitor();
    try {
      if (a.repoPrivate === false) {
        a.videoUrl = `${RAW}/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/${encodeURIComponent(a.branch)}/out.mp4?v=${Date.now()}`;
        const check = await fetch(a.videoUrl, {method: 'GET', headers: {Range: 'bytes=0-0'}});
        if (!check.ok) throw new Error('MP4 belum tersedia di alamat raw GitHub.');
        a.videoViaApi = false;
      } else {
        const response = await api(`/repos/${a.owner}/${a.repo}/contents/out.mp4?ref=${encodeURIComponent(a.branch)}`, {raw: true, noStore: true});
        const blob = await response.blob();
        if (a.objectUrl) URL.revokeObjectURL(a.objectUrl);
        a.objectUrl = URL.createObjectURL(blob);
        a.videoUrl = a.objectUrl;
        a.videoBlob = blob;
        a.videoViaApi = true;
      }
      const video = $('videoHasil');
      if (video.getAttribute('src') !== a.videoUrl) video.src = a.videoUrl;
      a.videoReady = true;
    } catch (error) {
      a.videoError = hintFor(error);
    }
    updateMonitor();
  }

  function downloadName(a) {
    const base = String((a.meta && a.meta.name) || 'render').replace(/\.zip$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-');
    return `${base || 'render'}-${a.meta.res}p.mp4`;
  }

  async function downloadVideo() {
    const a = state.active;
    if (!a || !a.videoUrl) return;
    const button = $('btnUnduh');
    button.disabled = true;
    setText($('btnUnduhText'), 'Menyiapkan unduhan...');
    try {
      let blob = a.videoBlob;
      if (!blob) {
        const response = await fetch(a.videoUrl);
        if (!response.ok) throw new Error('MP4 tidak bisa diunduh dari GitHub.');
        blob = await response.blob();
      }
      const linkUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = linkUrl;
      link.download = downloadName(a);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(linkUrl), 30000);
      announce(`Unduhan ${downloadName(a)} dimulai.`);
    } catch (error) {
      showError($('resultWarn'), `Unduhan gagal. ${hintFor(error)}`);
    } finally {
      button.disabled = false;
      setText($('btnUnduhText'), 'Unduh MP4');
    }
  }

  async function startRender() {
    if (!state.zip || state.busy) return;
    showError($('renderError'), '');
    if (!state.repo || state.repoState !== 'ready') {
      await prepareRepo();
      if (!state.repo || state.repoState !== 'ready') {
        showError($('renderError'), state.repoError || 'Repo mesin belum siap.');
        return;
      }
    }
    state.busy = true;
    updateSubmit();
    setText($('btnRenderText'), 'Menyiapkan job...');

    const owner = state.user.login;
    const repo = state.repo.name;
    const branch = makeBranch();
    const createdAt = new Date().toISOString();
    const meta = {
      name: state.zip.name,
      res: state.res,
      audio: state.audio ? state.audio.name : null,
      createdAt,
      job: branch,
    };
    const initialStatus = {state: 'queued', stage: 'menunggu mesin', progress: 0, updatedAt: createdAt};
    const a = {
      branch,
      owner,
      repo,
      repoPrivate: state.repo.private,
      meta,
      status: initialStatus,
      phase: 'preparing',
      stage: 'menyiapkan branch job',
      progress: 0,
      run: null,
      logUrl: actionsBranchUrl(owner, repo, branch),
      cancelRequested: false,
      failTitle: '',
      failMessage: '',
      failDetail: '',
    };
    state.active = a;
    stopPolling();
    updateMonitor();
    updateSubmit();

    try {
      const engine = await loadEngine();
      const files = [
        {path: 'project.zip', file: state.zip},
        ...(state.audio ? [{path: `audio.${extOf(state.audio.name)}`, file: state.audio}] : []),
        {path: 'meta.json', text: JSON.stringify(meta, null, 2)},
        {path: 'status.json', text: JSON.stringify(initialStatus, null, 2)},
        {path: '.github/workflows/render.yml', text: engine['workflow.yml']},
        {path: 'engine/package.json', text: engine['package.json']},
        {path: 'engine/package-lock.json', text: engine['package-lock.json']},
        {path: 'engine/render.mjs', text: engine['render.mjs']},
        {path: 'engine/failsafe.mjs', text: engine['failsafe.mjs']},
      ];
      let uploaded = 0;
      const blobs = await mapLimit(files, 3, async (entry) => {
        a.stage = `mengunggah ${uploaded + 1} dari ${files.length} file ke GitHub`;
        updateMonitor();
        const content = entry.file ? await base64FromFile(entry.file) : base64FromText(entry.text);
        const blob = await api(`/repos/${owner}/${repo}/git/blobs`, {
          method: 'POST',
          body: {content, encoding: 'base64'},
        });
        uploaded += 1;
        a.progress = (uploaded / files.length) * 0.5;
        updateMonitor();
        return {path: entry.path, sha: blob.sha};
      });

      a.stage = 'membuat cabang job';
      a.progress = 0.55;
      updateMonitor();
      const tree = await api(`/repos/${owner}/${repo}/git/trees`, {
        method: 'POST',
        body: {
          tree: blobs.map((blob) => ({path: blob.path, mode: '100644', type: 'blob', sha: blob.sha})),
        },
      });
      const commit = await api(`/repos/${owner}/${repo}/git/commits`, {
        method: 'POST',
        body: {message: `job render: ${meta.name}`, tree: tree.sha, parents: []},
      });
      await api(`/repos/${owner}/${repo}/git/refs`, {
        method: 'POST',
        body: {ref: `refs/heads/${branch}`, sha: commit.sha},
      });
      a.branchCreated = true;

      a.stage = 'menjalankan GitHub Actions';
      a.progress = 0.6;
      updateMonitor();
      try {
        await api(`/repos/${owner}/${repo}/actions/workflows/render.yml/dispatches`, {
          method: 'POST',
          body: {ref: branch, inputs: {job: branch, res: String(meta.res)}},
        });
      } catch (error) {
        try {
          await api(`/repos/${owner}/${repo}/git/refs/heads/${branch}`, {method: 'DELETE'});
        } catch {}
        const err = new Error(`${hintFor(error, 'dispatch')} Cabang job dibatalkan.`);
        err.friendly = err.message;
        throw err;
      }

      a.phase = 'running';
      a.stage = 'menunggu runner GitHub';
      a.progress = 0;
      a.dispatchedAt = Date.now();
      a.stallWarning = null;
      upsertHistory(a);
      renderHistory();
      startPolling();
      updateMonitor();
      updateSubmit();
      announce('Render dikirim ke GitHub Actions. Progres diperbarui otomatis.');
    } catch (error) {
      failActive('Job belum bisa dimulai.', hintFor(error), error && error.detail ? String(error.detail).slice(0, 800) : '');
    } finally {
      state.busy = false;
      setText($('btnRenderText'), 'Mulai render');
      updateSubmit();
      updateStrip();
    }
  }

  async function cancelActive() {
    const a = state.active;
    if (!a || !a.run || !a.run.id) return;
    $('btnCancel').disabled = true;
    try {
      await api(`/repos/${a.owner}/${a.repo}/actions/runs/${a.run.id}/cancel`, {method: 'POST'});
      a.cancelRequested = true;
      a.cancelError = null;
      updateMonitor();
      announce('Perintah batal dikirim ke GitHub Actions.');
    } catch (error) {
      a.cancelError = hintFor(error);
      updateMonitor();
    } finally {
      $('btnCancel').disabled = false;
    }
  }

  /* Riwayat */

  function historyKey() {
    return `${state.user ? state.user.login : ''}/${state.repoName}`;
  }

  function saveHistoryCache(items) {
    const cache = loadStore(LS.history, {});
    cache[historyKey()] = {items, updatedAt: new Date().toISOString()};
    saveStore(LS.history, cache);
  }

  function loadHistoryCacheOnly() {
    const cache = loadStore(LS.history, {});
    const entry = cache[historyKey()];
    state.history = entry && Array.isArray(entry.items) ? entry.items : [];
    if (state.history.length) state.historyState = 'ready';
    renderHistory();
    updateStrip();
  }

  async function listJobBranches(owner, repo) {
    const names = [];
    for (let page = 1; page <= 3; page += 1) {
      const data = await api(`/repos/${owner}/${repo}/branches?per_page=100&page=${page}`);
      const list = Array.isArray(data) ? data : [];
      names.push(...list.map((b) => b.name));
      if (list.length < 100) break;
    }
    return names.filter((name) => /^job-/.test(name)).sort().reverse();
  }

  async function loadHistory() {
    if (!state.user || !state.repo) return;
    const owner = state.user.login;
    const repo = state.repo.name;
    state.historyState = 'loading';
    state.historyError = null;
    renderHistory();
    updateStrip();
    try {
      const branches = await listJobBranches(owner, repo);
      const items = await mapLimit(branches.slice(0, 30), 6, async (branch) => {
        const [meta, status] = await Promise.all([
          rawText(`/repos/${owner}/${repo}/contents/meta.json?ref=${encodeURIComponent(branch)}`).then(JSON.parse).catch(() => null),
          rawText(`/repos/${owner}/${repo}/contents/status.json?ref=${encodeURIComponent(branch)}`).then(JSON.parse).catch(() => null),
        ]);
        if (!meta && !status) return null;
        return {
          branch,
          meta: meta || {},
          status: status || {state: 'queued'},
          cachedAt: new Date().toISOString(),
        };
      });
      state.history = items.filter(Boolean).sort((x, y) => branchTime(y.branch) - branchTime(x.branch));
      state.historyState = 'ready';
      saveHistoryCache(state.history);
    } catch (error) {
      state.historyState = 'error';
      state.historyError = hintFor(error);
    }
    renderHistory();
    updateStrip();
  }

  const STATE_LABELS = {
    done: 'Selesai',
    error: 'Gagal',
    cancelled: 'Dibatalkan',
    working: 'Berjalan',
    queued: 'Antrean',
  };

  function ledgerMessage(kind, title, detail, buttonId) {
    const box = document.createElement('div');
    box.className = `ledger-${kind}`;
    const strong = document.createElement('strong');
    strong.textContent = title;
    const p = document.createElement('p');
    p.textContent = detail;
    box.append(strong, p);
    if (buttonId) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-outline btn-small';
      button.dataset.action = buttonId;
      button.textContent = buttonId === 'retry-repo' ? 'Siapkan ulang repo' : 'Muat ulang';
      box.appendChild(button);
    }
    $('historyList').replaceChildren(box);
  }

  function renderHistory() {
    const list = $('historyList');
    const count = $('historyCount');
    if (state.repoState === 'error' && !state.history.length) {
      setText(count, 'repo belum siap');
      ledgerMessage('error', 'Repo mesin belum siap.', state.repoError || 'Periksa izin token lalu coba lagi.', 'retry-repo');
      return;
    }
    if (state.historyState === 'loading' && !state.history.length) {
      setText(count, 'memuat...');
      const box = document.createElement('div');
      box.className = 'ledger-loading';
      for (let i = 0; i < 3; i += 1) {
        const line = document.createElement('div');
        line.className = i === 2 ? 'skeleton-line short' : 'skeleton-line';
        box.appendChild(line);
      }
      const p = document.createElement('p');
      p.textContent = 'Membaca cabang job dari repo mesin.';
      box.appendChild(p);
      list.replaceChildren(box);
      return;
    }
    if (state.historyState === 'error' && !state.history.length) {
      setText(count, 'gagal memuat');
      ledgerMessage('error', 'Riwayat tidak bisa dibaca.', state.historyError || 'Coba muat ulang.', 'retry-history');
      return;
    }

    const rows = state.history.slice();
    const activeBranch = state.active && state.active.branch;
    if (state.active && !rows.some((item) => item.branch === state.active.branch)) {
      rows.unshift({
        branch: state.active.branch,
        meta: state.active.meta,
        status: state.active.status,
      });
    }
    if (!rows.length) {
      setText(count, '0 job');
      ledgerMessage(
        'empty',
        'Belum ada render.',
        'Mulai dari panel Render baru. Setiap job membuat satu cabang bernama job- di repo mesin kamu.'
      );
      return;
    }
    setText(count, `${rows.length} job`);

    const nodes = rows.map((item) => {
      const status = item.status || {state: 'queued'};
      const meta = item.meta || {};
      const live = item.branch === activeBranch ? state.active : null;
      const viewStatus = live && live.status ? live.status : status;
      const stateKey = TERMINAL.has(viewStatus.state) || STATE_LABELS[viewStatus.state] ? viewStatus.state : 'queued';
      const row = document.createElement('li');
      row.className = 'job-row';
      row.dataset.branch = item.branch;

      const main = document.createElement('div');
      main.className = 'job-main';
      const title = document.createElement('div');
      title.className = 'job-title';
      const dot = document.createElement('span');
      dot.className = 'job-dot';
      dot.dataset.state = stateKey;
      dot.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'job-name';
      name.textContent = meta.name || item.branch;
      title.append(dot, name);
      const sub = document.createElement('div');
      sub.className = 'job-sub';
      const badge = document.createElement('span');
      badge.className = 'job-badge';
      badge.dataset.state = stateKey;
      badge.textContent = STATE_LABELS[stateKey] || 'Antrean';
      const res = document.createElement('span');
      res.textContent = meta.res ? `${meta.res}p` : 'resolusi tidak tercatat';
      const when = document.createElement('span');
      when.textContent = dateText(meta.createdAt || new Date(branchTime(item.branch)).toISOString());
      sub.append(badge, res, when);
      main.append(title, sub);

      const duration = document.createElement('div');
      duration.className = 'job-fact';
      const durationLabel = document.createElement('span');
      durationLabel.className = 'fact-label';
      durationLabel.textContent = 'Durasi';
      const durationValue = document.createElement('span');
      durationValue.className = 'fact-val';
      durationValue.textContent = secondsText(viewStatus.durationSeconds || meta.durationSeconds);
      duration.append(durationLabel, durationValue);

      const size = document.createElement('div');
      size.className = 'job-fact';
      const sizeLabel = document.createElement('span');
      sizeLabel.className = 'fact-label';
      sizeLabel.textContent = 'MP4';
      const sizeValue = document.createElement('span');
      sizeValue.className = 'fact-val';
      sizeValue.textContent = formatBytes(viewStatus.sizeBytes || meta.sizeBytes);
      size.append(sizeLabel, sizeValue);

      const actions = document.createElement('div');
      actions.className = 'job-actions';
      if (state.deleting === item.branch) {
        actions.classList.add('job-confirm');
        const ask = document.createElement('span');
        ask.className = 'confirm-text';
        ask.textContent = 'Hapus cabang job?';
        const yes = document.createElement('button');
        yes.type = 'button';
        yes.className = 'row-btn danger';
        yes.dataset.action = 'confirm-delete';
        yes.textContent = 'Ya, hapus';
        const no = document.createElement('button');
        no.type = 'button';
        no.className = 'row-btn';
        no.dataset.action = 'cancel-delete';
        no.textContent = 'Batal';
        actions.append(ask, yes, no);
      } else {
        const view = document.createElement('button');
        view.type = 'button';
        view.className = 'row-btn';
        view.dataset.action = 'view';
        view.textContent = 'Lihat';
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'row-btn';
        remove.dataset.action = 'delete';
        remove.textContent = 'Hapus';
        const runningActive = live && (live.phase === 'preparing' || live.phase === 'running');
        remove.disabled = !!runningActive;
        remove.title = runningActive ? 'Selesaikan atau batalkan render aktif dulu' : '';
        actions.append(view, remove);
      }

      row.append(main, duration, size, actions);
      return row;
    });

    const ul = document.createElement('ul');
    ul.className = 'ledger-list';
    ul.style.listStyle = 'none';
    ul.style.margin = '0';
    ul.style.padding = '0';
    ul.append(...nodes);
    list.replaceChildren(ul);

    if (state.deleting) {
      const confirm = list.querySelector('[data-action="confirm-delete"]');
      if (confirm) confirm.focus();
    }
  }

  function openHistoryItem(branch) {
    if (state.active && state.active.branch !== branch && (state.active.phase === 'preparing' || state.active.phase === 'running')) {
      announce('Render masih berjalan. Selesaikan atau batalkan dulu sebelum membuka job lain.');
      return;
    }
    const item = state.history.find((h) => h.branch === branch);
    if (!item) return;
    if (state.active && state.active.branch === branch) {
      updateMonitor();
      return;
    }
    clearActiveVideo();
    const status = item.status || {state: 'queued'};
    const phase = status.state === 'done' ? 'done' : TERMINAL.has(status.state) ? status.state : 'running';
    state.active = {
      branch,
      owner: state.user.login,
      repo: state.repo ? state.repo.name : state.repoName,
      repoPrivate: state.repo ? state.repo.private : null,
      meta: item.meta || {},
      status,
      phase,
      stage: status.stage || 'status tersimpan',
      progress: status.progress || 0,
      run: null,
      logUrl: actionsBranchUrl(state.user.login, state.repo ? state.repo.name : state.repoName, branch),
      cancelRequested: false,
      failTitle: phase === 'cancelled' ? 'Render dibatalkan.' : 'Render tidak selesai.',
      failMessage: status.message || '',
      failDetail: status.detail || '',
      fromHistory: true,
    };
    stopPolling();
    updateMonitor();
    updateSubmit();
    if (phase === 'done') prepareVideo(state.active);
  }

  async function deleteHistoryBranch(branch) {
    if (!state.user || !state.repo) return;
    const button = $('historyList').querySelector('[data-action="confirm-delete"]');
    if (button) button.disabled = true;
    try {
      await api(`/repos/${state.user.login}/${state.repo.name}/git/refs/heads/${encodeURIComponent(branch)}`, {method: 'DELETE'});
      state.history = state.history.filter((item) => item.branch !== branch);
      saveHistoryCache(state.history);
      if (state.active && state.active.branch === branch) {
        clearActiveVideo();
        state.active = null;
        stopPolling();
      }
      state.deleting = null;
      updateStrip();
      updateSubmit();
      announce('Cabang job dihapus dari repo mesin.');
    } catch (error) {
      state.deleting = null;
      announce(hintFor(error));
    }
    renderHistory();
    updateMonitor();
  }

  /* Setelan */

  function openSettings() {
    $('inputRepo').value = state.repoName;
    setText($('repoOwner'), `@${state.user ? state.user.login : ''}/`);
    const base = `${GH}/${state.user ? state.user.login : ''}/${state.repoName}`;
    $('linkRepo').href = base;
    $('linkActions').href = `${base}/actions`;
    showError($('repoError'), '');
    showError($('repoOk'), '');
    $('dlgSetelan').showModal();
  }

  async function saveSettings(event) {
    event.preventDefault();
    showError($('repoError'), '');
    showError($('repoOk'), '');
    const name = $('inputRepo').value.trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) {
      showError($('repoError'), 'Nama repo hanya boleh berisi huruf, angka, titik, garis bawah, dan tanda hubung.');
      return;
    }
    if (state.active && (state.active.phase === 'preparing' || state.active.phase === 'running')) {
      showError($('repoError'), 'Selesaikan atau batalkan render aktif dulu sebelum mengganti repo.');
      return;
    }
    if (name === state.repoName) {
      $('dlgSetelan').close();
      return;
    }
    state.repoName = name;
    saveStore(LS.config, {repo: name});
    state.repo = null;
    state.repoState = 'idle';
    state.history = [];
    state.historyState = 'idle';
    state.active = null;
    clearActiveVideo();
    stopPolling();
    $('dlgSetelan').close();
    updateStrip();
    updateMonitor();
    renderHistory();
    announce('Nama repo disimpan. Memeriksa repo mesin yang baru.');
    prepareRepo();
  }

  /* Event */

  function bindEvents() {
    $('formConnect').addEventListener('submit', (event) => {
      event.preventDefault();
      const token = $('inputToken').value.trim();
      if (!token) {
        showError($('gateError'), 'Masukkan token GitHub dulu. Token bisa dibuat dari tautan di kartu ini.');
        $('inputToken').focus();
        return;
      }
      connect(token);
    });

    $('btnToggleToken').addEventListener('click', () => {
      const input = $('inputToken');
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      const button = $('btnToggleToken');
      button.textContent = showing ? 'Lihat' : 'Sembunyikan';
      button.setAttribute('aria-label', showing ? 'Tampilkan token' : 'Sembunyikan token');
      button.setAttribute('aria-pressed', String(!showing));
    });

    const pickZip = () => $('inputZip').click();
    const pickAudio = () => $('inputAudio').click();
    $('btnPilihZip').addEventListener('click', pickZip);
    $('btnGantiZip').addEventListener('click', pickZip);
    $('btnPilihAudio').addEventListener('click', pickAudio);
    $('btnGantiAudio').addEventListener('click', pickAudio);
    $('btnHapusZip').addEventListener('click', () => setZip(null));
    $('btnHapusAudio').addEventListener('click', () => setAudio(null));

    $('inputZip').addEventListener('change', (event) => {
      setZip(event.target.files && event.target.files[0]);
      event.target.value = '';
    });
    $('inputAudio').addEventListener('change', (event) => {
      setAudio(event.target.files && event.target.files[0]);
      event.target.value = '';
    });

    const drop = $('dropZone');
    ['dragenter', 'dragover'].forEach((type) => {
      drop.addEventListener(type, (event) => {
        event.preventDefault();
        drop.dataset.over = 'true';
      });
    });
    ['dragleave', 'dragend'].forEach((type) => {
      drop.addEventListener(type, (event) => {
        event.preventDefault();
        if (!drop.contains(event.relatedTarget)) drop.dataset.over = 'false';
      });
    });
    drop.addEventListener('drop', (event) => {
      event.preventDefault();
      drop.dataset.over = 'false';
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (file) setZip(file);
    });

    document.querySelectorAll('input[name="res"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        if (radio.checked) {
          state.res = Number(radio.value);
          if (state.active && state.active.phase === 'preparing') updateMonitor();
        }
      });
    });

    $('formRender').addEventListener('submit', (event) => {
      event.preventDefault();
      startRender();
    });
    $('btnCancel').addEventListener('click', cancelActive);
    $('btnUnduh').addEventListener('click', downloadVideo);
    $('btnResetMonitor').addEventListener('click', resetMonitor);
    $('btnRefreshHistory').addEventListener('click', () => {
      if (state.repoState === 'error') prepareRepo();
      else loadHistory();
    });

    $('historyList').addEventListener('click', (event) => {
      const button = event.target.closest('[data-action]');
      if (!button || button.disabled) return;
      const row = button.closest('.job-row');
      const branch = row && row.dataset.branch;
      if (!branch) return;
      switch (button.dataset.action) {
        case 'view':
          openHistoryItem(branch);
          break;
        case 'delete':
          state.deleting = branch;
          renderHistory();
          break;
        case 'cancel-delete':
          state.deleting = null;
          renderHistory();
          break;
        case 'confirm-delete':
          deleteHistoryBranch(branch);
          break;
        case 'retry-repo':
          prepareRepo();
          break;
        case 'retry-history':
          loadHistory();
          break;
        default:
          break;
      }
    });

    $('btnSetelan').addEventListener('click', openSettings);
    $('btnTutupSetelan').addEventListener('click', () => $('dlgSetelan').close());
    $('formSetelan').addEventListener('submit', saveSettings);
    $('btnKeluar').addEventListener('click', () => logout('Token dihapus dari perangkat ini. Masukkan PAT untuk menyambung lagi.', true));
    $('btnGantiToken').addEventListener('click', () => logout('Token dihapus dari perangkat ini. Masukkan PAT baru untuk menyambung lagi.', true));

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.active && state.active.phase === 'running') pollNow();
    });
  }

  function init() {
    bindEvents();
    const preview = $('previewVideo');
    if (preview && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      preview.removeAttribute('autoplay');
      preview.pause();
    }
    const config = loadStore(LS.config, {});
    state.repoName = (config && config.repo) || 'render-engine';
    $('inputRepo').value = state.repoName;
    const session = loadStore(LS.session, null);
    if (session && session.token && session.user && session.user.login) {
      state.token = session.token;
      state.user = session.user;
      showWorkspace();
      renderFiles();
      updateMonitor();
      renderHistory();
      verifySession();
    } else {
      if (session && session.token) dropStore(LS.session);
      showGate('', false);
      renderFiles();
      updateMonitor();
    }
  }

  init();
})();
