// Mesin render Render Studio.
// Dijalankan oleh GitHub Actions di branch job: node engine/render.mjs
// Tugasnya: unzip project Remotion, bundle, render MP4, lalu tulis
// status.json + meta.json + out.mp4 ke branch job dan push kembali.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {execFileSync, spawnSync} from 'node:child_process';

const require = createRequire(import.meta.url);

const ROOT = process.cwd();
const BRANCH = process.env.JOB_BRANCH || process.env.GITHUB_REF_NAME || '';
const RES = Number(process.env.JOB_RES || 1080);
const ENGINE_DIR = path.join(ROOT, 'engine');
const WORK = path.join(ENGINE_DIR, 'work');
const STATUS_FILE = path.join(ROOT, 'status.json');
const META_FILE = path.join(ROOT, 'meta.json');
const OUT_FILE = path.join(ROOT, 'out.mp4');
const MAX_UPLOAD = 98 * 1024 * 1024; // batas aman GitHub untuk satu file

const startedAt = Date.now();

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

const status = readJson(STATUS_FILE, {state: 'queued', progress: 0});
const meta = readJson(META_FILE, {});

Object.assign(status, {
  state: 'working',
  stage: 'menyiapkan',
  progress: 0,
  startedAt: new Date(startedAt).toISOString(),
  updatedAt: new Date(startedAt).toISOString(),
});
delete status.message;
delete status.error;

function writeStatus(patch = {}) {
  Object.assign(status, patch, {updatedAt: new Date().toISOString()});
  if (typeof status.progress === 'number') {
    status.progress = Math.max(0, Math.min(1, status.progress));
    const elapsed = (Date.now() - startedAt) / 1000;
    status.elapsedSeconds = Math.round(elapsed);
    if (status.progress > 0.04 && status.progress < 0.995) {
      status.etaSeconds = Math.round((elapsed / status.progress) * (1 - status.progress));
    } else if (status.progress >= 0.995) {
      status.etaSeconds = 0;
    }
  }
  fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2));
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'render-bot',
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'render-bot@users.noreply.github.com',
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'render-bot',
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'render-bot@users.noreply.github.com',
};

function git(args, env = {}) {
  const r = spawnSync('git', args, {cwd: ROOT, encoding: 'utf8', env: {...GIT_ENV, ...env}});
  if (r.status !== 0) {
    throw new Error(`git ${args[0]} gagal: ${(r.stderr || r.stdout || '').trim().slice(0, 400)}`);
  }
  return (r.stdout || '').trim();
}

let lastPushAt = 0;
function pushProgress(force = false) {
  if (!BRANCH) return;
  const now = Date.now();
  if (!force && now - lastPushAt < 8000) return;
  lastPushAt = now;
  try {
    git(['add', '--', 'status.json']);
    const diff = spawnSync('git', ['diff', '--cached', '--quiet'], {cwd: ROOT});
    if (diff.status === 0) return;
    const pct = Math.round((status.progress || 0) * 100);
    const msg = status.state === 'done' ? 'selesai' : `progres ${pct}%`;
    git(['commit', '-m', `status: ${msg}`]);
    git(['push', 'origin', `HEAD:refs/heads/${BRANCH}`]);
  } catch (err) {
    console.warn('[render] gagal mengirim progres:', err.message);
  }
}

// Tulis satu commit yatim (tanpa riwayat) berisi file akhir saja, lalu force-push.
// Branch job jadi ringan: hanya out.mp4 + status.json + meta.json.
function publishFinal(files, message) {
  const indexFile = path.join(ROOT, '.git', `final-index-${process.pid}`);
  try {
    fs.rmSync(indexFile, {force: true});
  } catch {}
  const env = {GIT_INDEX_FILE: indexFile};
  try {
    git(['read-tree', '--empty'], env);
    git(['add', '--', ...files], env);
    const tree = git(['write-tree'], env);
    const commit = git(['commit-tree', tree, '-m', message], env);
    git(['push', '--force', 'origin', `${commit}:refs/heads/${BRANCH}`]);
  } finally {
    try {
      fs.rmSync(indexFile, {force: true});
    } catch {}
  }
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walkFiles(full, base, out);
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

function failMessage(err) {
  const raw = String((err && err.stack) || (err && err.message) || err);
  return raw.split('\n').slice(0, 6).join('\n').slice(0, 700);
}

function messageFor(err) {
  const text = String((err && err.message) || err);
  if (/package\.json tidak ada/i.test(text)) {
    return 'ZIP tidak berisi package.json. Pastikan ZIP adalah project Remotion (bukan hanya folder hasil build).';
  }
  if (/src\/index\.(ts|tsx|js)/i.test(text)) {
    return 'src/index.ts tidak ditemukan di dalam ZIP. File itu wajib ada dan memanggil registerRoot().';
  }
  if (/registerRoot/i.test(text) && /tidak dipanggil/i.test(text)) {
    return 'registerRoot() tidak pernah dipanggil di src/index.ts. Periksa file Root project.';
  }
  if (/Tidak ada <Composition>|No composition/i.test(text)) {
    return 'Tidak ada <Composition> di Root project. Tambahkan minimal satu Composition.';
  }
  if (/Cannot find module|Module not found|Can't resolve/i.test(text)) {
    return `Project memakai pustaka yang belum didukung mesin ini: ${text.slice(0, 220)}. Pustaka yang tersedia: remotion, react, react-dom, three, @remotion/three, @remotion/media, @react-three/fiber, @react-three/postprocessing, postprocessing.`;
  }
  if (/timeout|DelayRender/i.test(text) && /frame/i.test(text)) {
    return `Satu frame terlalu lama dirender (lewat batas waktu). Coba resolusi lebih kecil. Detail: ${text.slice(0, 180)}`;
  }
  if (/ENOSPC|no space left/i.test(text)) {
    return 'Ruang disk runner habis. Coba resolusi lebih kecil atau project lebih ringan.';
  }
  if (/out of memory|OOM|heap/i.test(text)) {
    return 'Memori runner habis. Coba resolusi lebih kecil.';
  }
  return text.slice(0, 400);
}

async function main() {
  // 1. Siapkan folder kerja
  fs.rmSync(WORK, {recursive: true, force: true});
  fs.mkdirSync(WORK, {recursive: true});
  writeStatus({stage: 'membuka ZIP', progress: 0.005});
  pushProgress(true);

  const zipPath = path.join(ROOT, 'project.zip');
  if (!fs.existsSync(zipPath)) throw new Error('project.zip tidak ada di branch job.');

  // 2. Ekstrak ZIP
  writeStatus({stage: 'mengekstrak project'});
  const rawDir = path.join(WORK, 'raw');
  fs.mkdirSync(rawDir, {recursive: true});
  try {
    execFileSync('unzip', ['-q', '-o', zipPath, '-d', rawDir], {stdio: 'pipe'});
  } catch {
    // fallback kalau unzip tidak ada di runner
    execFileSync('python3', ['-c', 'import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zipPath, rawDir], {stdio: 'pipe'});
  }

  // 3. Cari root project (package.json paling atas)
  const files = walkFiles(rawDir);
  const pkgCandidates = files
    .filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes('node_modules') && !f.includes('__MACOSX'))
    .sort((a, b) => a.split('/').length - b.split('/').length);
  if (!pkgCandidates.length) throw new Error('package.json tidak ada di dalam ZIP');
  const projPrefix = pkgCandidates[0].replace(/package\.json$/, '');
  const projectDir = path.join(WORK, 'project');
  const srcRoot = path.join(rawDir, projPrefix);
  fs.cpSync(srcRoot, projectDir, {
    recursive: true,
    filter: (p) => {
      const parts = path.relative(srcRoot, p).split(path.sep);
      return !parts.includes('node_modules') && !parts.includes('.git');
    },
  });

  const entries = ['src/index.ts', 'src/index.tsx', 'src/index.js', 'src/index.jsx'];
  const entryRel = entries.find((e) => fs.existsSync(path.join(projectDir, e)));
  if (!entryRel) throw new Error('src/index.ts tidak ditemukan di dalam ZIP');
  const entryPoint = path.join(projectDir, entryRel);

  // 4. Audio: upload pengguna, lalu audio bawaan ZIP (sama seperti situs lama)
  const uploadedAudio = fs
    .readdirSync(ROOT)
    .find((f) => /^audio\.[a-z0-9]{2,5}$/i.test(f) && fs.statSync(path.join(ROOT, f)).isFile());
  const audioCandidates = [
    uploadedAudio && {file: path.join(ROOT, uploadedAudio), name: uploadedAudio},
    {file: path.join(projectDir, 'audio/out/mix.wav'), name: 'audio/out/mix.wav'},
    {file: path.join(projectDir, 'voice/voice.wav'), name: 'voice/voice.wav'},
    {file: path.join(projectDir, 'voice/voice.mp3'), name: 'voice/voice.mp3'},
  ].filter(Boolean);
  const chosenAudio = audioCandidates.find((c) => fs.existsSync(c.file) && fs.statSync(c.file).size > 0);
  let audioPublicName = null;
  if (chosenAudio) {
    const ext = path.extname(chosenAudio.name).toLowerCase() || '.wav';
    audioPublicName = `__rs_audio${ext}`;
    fs.mkdirSync(path.join(projectDir, 'public'), {recursive: true});
    fs.copyFileSync(chosenAudio.file, path.join(projectDir, 'public', audioPublicName));
  }
  writeStatus({audio: chosenAudio ? chosenAudio.name : null});

  // 5. Shim 'remotion' supaya audio disuntikkan ke semua <Composition>
  //    (persis seperti pembungkus <Audio> di renderer web).
  const remotionEntry = path.resolve(require.resolve('remotion'), '..', '..', 'esm', 'index.mjs');
  const shimPath = path.join(projectDir, '__rs_shim.ts');
  fs.writeFileSync(
    shimPath,
    [
      `import * as R from ${JSON.stringify(remotionEntry)};`,
      `import * as React from 'react';`,
      `export * from ${JSON.stringify(remotionEntry)};`,
      `const BaseComposition = R.Composition;`,
      `const Audio = R.Audio;`,
      `const staticFile = R.staticFile;`,
      `const audioName = ${JSON.stringify(audioPublicName)};`,
      `export const Composition = (props) => {`,
      `  const Comp = props.component;`,
      `  return React.createElement(BaseComposition, Object.assign({}, props, {`,
      `    component: (p) => React.createElement(React.Fragment, null,`,
      `      React.createElement(Comp, p),`,
      `      audioName ? React.createElement(Audio, {src: staticFile(audioName)}) : null`,
      `    ),`,
      `  }));`,
      `};`,
      ``,
    ].join('\n')
  );

  // 6. Muat mesin Remotion (baru setelah status & shim siap)
  writeStatus({stage: 'memuat mesin Remotion'});
  pushProgress(true);
  const {bundle} = await import('@remotion/bundler');
  const {ensureBrowser, getCompositions, renderMedia} = await import('@remotion/renderer');

  const browserExecutable = process.env.JOB_BROWSER_EXECUTABLE || null;
  const binariesDirectory = process.env.JOB_BINARIES_DIR || null;
  writeStatus({stage: 'menyiapkan browser', progress: 0.01});
  pushProgress(true);
  if (!browserExecutable) await ensureBrowser();

  // 7. Bundle project
  writeStatus({stage: 'memaket project', progress: 0.02});
  pushProgress(true);
  const publicDir = fs.existsSync(path.join(projectDir, 'public'))
    ? path.join(projectDir, 'public')
    : path.join(WORK, 'public-kosong');
  fs.mkdirSync(publicDir, {recursive: true});

  const serveUrl = await bundle({
    entryPoint,
    publicDir,
    webpackOverride: (config) => {
      const prev = config.resolve?.alias;
      return {
        ...config,
        resolve: {
          ...config.resolve,
          alias: {
            // Harus di depan alias `remotion` bawaan Remotion: plugin alias
            // webpack dipakai sesuai urutan kunci, `remotion$` harus lebih dulu.
            'remotion$': shimPath,
            ...(prev && !Array.isArray(prev) ? prev : {}),
          },
        },
      };
    },
    onProgress: (p) => {
      writeStatus({progress: 0.02 + (Math.min(100, p) / 100) * 0.06});
    },
  });

  // 8. Pilih komposisi: id "Film" kalau ada, kalau tidak yang pertama
  writeStatus({stage: 'membaca komposisi', progress: 0.085});
  pushProgress(true);
  const comps = await getCompositions(serveUrl, {inputProps: {}, browserExecutable, binariesDirectory});
  if (!comps || !comps.length) throw new Error('Tidak ada <Composition> di Root project.');
  const comp = comps.find((c) => c.id === 'Film') || comps[0];

  const minDim = Math.min(comp.width, comp.height);
  const scale = RES / minDim;
  const crf = RES >= 1440 ? 21 : RES >= 1080 ? 19 : 18;
  const concurrency = Math.max(2, Math.min(4, os.cpus().length || 2));
  const props = comp.props ?? comp.defaultProps ?? {};

  Object.assign(meta, {
    id: comp.id,
    sourceWidth: comp.width,
    sourceHeight: comp.height,
    width: Math.round(comp.width * scale),
    height: Math.round(comp.height * scale),
    fps: comp.fps,
    durationInFrames: comp.durationInFrames,
    durationSeconds: Math.round((comp.durationInFrames / comp.fps) * 100) / 100,
    crf,
    concurrency,
  });

  // 9. Render
  writeStatus({stage: 'merender', progress: 0.1, totalFrames: comp.durationInFrames});
  pushProgress(true);
  console.log(`[render] ${comp.id} ${comp.width}x${comp.height}@${comp.fps} -> ${meta.width}x${meta.height} (${RES}p, crf ${crf})`);

  await renderMedia({
    composition: comp,
    serveUrl,
    codec: 'h264',
    crf,
    pixelFormat: 'yuv420p',
    x264Preset: 'medium',
    audioCodec: 'aac',
    audioBitrate: '320k',
    scale,
    concurrency,
    outputLocation: OUT_FILE,
    inputProps: props,
    timeoutInMilliseconds: 120000,
    browserExecutable,
    binariesDirectory,
    chromiumOptions: browserExecutable ? {gl: 'swangle'} : undefined,
    onProgress: ({progress, renderedFrames, encodedFrames, stitchStage}) => {
      const p = typeof progress === 'number' && Number.isFinite(progress) ? progress : 0;
      writeStatus({
        progress: Math.min(0.99, 0.1 + p * 0.89),
        renderedFrames,
        encodedFrames,
        stitchStage: stitchStage || undefined,
        stage: p >= 0.99 ? 'menggabungkan audio' : 'merender',
      });
      pushProgress();
    },
  });

  if (!fs.existsSync(OUT_FILE)) throw new Error('Render selesai tetapi out.mp4 tidak ditemukan.');

  // 10. Selesai: tulis status akhir + commit bersih
  const sizeBytes = fs.statSync(OUT_FILE).size;
  Object.assign(meta, {
    sizeBytes,
    finishedAt: new Date().toISOString(),
    renderSeconds: Math.round((Date.now() - startedAt) / 1000),
    audio: chosenAudio ? chosenAudio.name : null,
  });
  fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2));
  writeStatus({
    state: 'done',
    stage: 'selesai',
    progress: 1,
    etaSeconds: 0,
    sizeBytes,
    width: meta.width,
    height: meta.height,
    fps: meta.fps,
    totalFrames: comp.durationInFrames,
    durationSeconds: meta.durationSeconds,
    renderSeconds: meta.renderSeconds,
    warning: sizeBytes > MAX_UPLOAD ? 'Ukuran MP4 di atas 90 MB. Kalau gagal diunduh dari situs, ambil langsung dari branch job.' : undefined,
    finishedAt: new Date().toISOString(),
  });
  publishFinal(['out.mp4', 'status.json', 'meta.json'], `selesai: ${comp.id} ${RES}p`);
  console.log(`[render] selesai: ${sizeBytes} bytes dalam ${meta.renderSeconds} detik`);
}

try {
  await main();
} catch (err) {
  console.error(err);
  writeStatus({state: 'error', stage: 'gagal', message: messageFor(err), detail: failMessage(err)});
  const finalFiles = ['status.json', 'meta.json'];
  if (fs.existsSync(META_FILE)) fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2));
  if (fs.existsSync(OUT_FILE)) finalFiles.push('out.mp4');
  try {
    publishFinal(finalFiles, 'gagal');
  } catch (e) {
    console.warn('[render] gagal menulis status akhir:', e.message);
  }
  process.exitCode = 1;
}
