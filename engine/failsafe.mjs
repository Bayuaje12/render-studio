// Penjaga terakhir: dipanggil workflow dengan `if: always()`.
// Kalau render.mjs mati sebelum menulis status akhir (dibatalkan, crash, kehabisan waktu),
// file ini menandai job sebagai dibatalkan/gagal supaya situs tidak menunggu selamanya.

import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const ROOT = process.cwd();
const BRANCH = process.env.JOB_BRANCH || process.env.GITHUB_REF_NAME || '';
const RESULT = process.env.JOB_RESULT || '';
const STATUS_FILE = path.join(ROOT, 'status.json');
const META_FILE = path.join(ROOT, 'meta.json');
const OUT_FILE = path.join(ROOT, 'out.mp4');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'render-bot',
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'render-bot@users.noreply.github.com',
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'render-bot',
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'render-bot@users.noreply.github.com',
};

function git(args, env = {}) {
  const r = spawnSync('git', args, {cwd: ROOT, encoding: 'utf8', env: {...GIT_ENV, ...env}});
  if (r.status !== 0) throw new Error(`git ${args[0]} gagal: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`);
  return (r.stdout || '').trim();
}

let status = null;
try {
  status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
} catch {}

const terminal = status && ['done', 'error', 'cancelled'].includes(status.state);
if (!terminal && BRANCH) {
  const cancelled = RESULT === 'cancelled';
  status = {
    ...(status || {}),
    state: cancelled ? 'cancelled' : 'error',
    stage: cancelled ? 'dibatalkan' : 'gagal',
    message: cancelled
      ? 'Render dibatalkan sebelum selesai.'
      : 'Proses di mesin GitHub berhenti sebelum selesai. Buka log workflow di GitHub untuk melihat penyebabnya.',
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2));

  const files = ['status.json'];
  if (fs.existsSync(META_FILE)) files.push('meta.json');
  if (fs.existsSync(OUT_FILE)) files.push('out.mp4');
  const indexFile = path.join(ROOT, '.git', `final-index-${process.pid}`);
  try {
    fs.rmSync(indexFile, {force: true});
  } catch {}
  try {
    git(['read-tree', '--empty'], {GIT_INDEX_FILE: indexFile});
    git(['add', '--', ...files], {GIT_INDEX_FILE: indexFile});
    const tree = git(['write-tree'], {GIT_INDEX_FILE: indexFile});
    const commit = git(['commit-tree', tree, '-m', cancelled ? 'dibatalkan' : 'gagal'], {GIT_INDEX_FILE: indexFile});
    git(['push', '--force', 'origin', `${commit}:refs/heads/${BRANCH}`]);
  } catch (err) {
    console.warn('[failsafe] gagal menulis status akhir:', err.message);
  } finally {
    try {
      fs.rmSync(indexFile, {force: true});
    } catch {}
  }
}
