// Runs the API and the BullMQ worker as two processes inside one Render
// free web service (one service = the whole 750 free hrs/mo budget).
// - If the API dies, the supervisor exits so Render restarts the service.
// - If the worker dies (e.g. Redis briefly unavailable), it is restarted with
//   backoff and NEVER takes the API down with it.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const children = new Map();
let shuttingDown = false;

function startProcess(name, args, { restartOnExit = false } = {}) {
  let delayMs = 1000;
  const run = () => {
    if (shuttingDown) return;
    console.log(`[supervisor] starting ${name}: node ${args.join(' ')}`);
    const child = spawn(process.execPath, args, { stdio: 'inherit', env: process.env });
    children.set(name, child);
    child.on('exit', (code, signal) => {
      children.delete(name);
      if (shuttingDown) return;
      console.error(`[supervisor] ${name} exited (code=${code} signal=${signal})`);
      if (name === 'api') {
        // API is the health-critical process: exit so Render restarts the service.
        console.error('[supervisor] API exited, stopping supervisor so Render restarts the service');
        shutdown(code ?? 1);
        return;
      }
      if (restartOnExit) {
        const wait = Math.min(delayMs, 60000);
        console.log(`[supervisor] restarting ${name} in ${wait}ms`);
        delayMs *= 2;
        setTimeout(run, wait);
      }
    });
  };
  run();
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children.values()) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 5000);
  // If children exit quickly, exit immediately.
  const check = setInterval(() => {
    if (children.size === 0) { clearInterval(check); process.exit(code); }
  }, 200);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

startProcess('api', [path.join(serverDir, 'src/index.js')]);
startProcess('worker', [path.join(serverDir, 'src/worker.js')], { restartOnExit: true });
console.log('[supervisor] MAYPILOT API + worker supervisor running');
