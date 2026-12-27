import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = dirname(fileURLToPath(import.meta.url));
const srcDir = join(rootDir, 'src');
const distEntry = join(rootDir, 'dist', 'index.js');

function newestMtimeMs(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = newestMtimeMs(full);
      if (sub > newest) newest = sub;
    } else if (entry.name.endsWith('.ts')) {
      const mt = statSync(full).mtimeMs;
      if (mt > newest) newest = mt;
    }
  }
  return newest;
}

function needsBuild() {
  if (!existsSync(distEntry)) return true;
  if (!existsSync(srcDir)) return false;
  return newestMtimeMs(srcDir) > statSync(distEntry).mtimeMs;
}

function ensureFfmpegStatic() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return;
  } catch {
    // System ffmpeg unavailable; ensure ffmpeg-static downloaded its binary (npm 11+ may block install scripts).
  }
  const pkgDir = join(rootDir, 'node_modules', 'ffmpeg-static');
  const binName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const binPath = join(pkgDir, binName);
  const installScript = join(pkgDir, 'install.js');
  if (!existsSync(binPath) && existsSync(installScript)) {
    console.log('[bootstrap] Downloading ffmpeg-static binary...');
    execFileSync(process.execPath, [installScript], { cwd: pkgDir, stdio: 'inherit' });
  }
}

ensureFfmpegStatic();

if (needsBuild()) {
  console.log('[bootstrap] Building TypeScript sources into dist/...');
  const tscBin = join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tscBin], { cwd: rootDir, stdio: 'inherit' });
}

await import('./dist/index.js');
