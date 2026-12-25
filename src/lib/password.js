import { Worker } from 'worker_threads';
import os from 'os';
import bcrypt from 'bcryptjs';

const MAX_WORKERS = Math.min(2, Math.max(1, os.cpus().length));
const IDLE_TERMINATE_MS = 60 * 1000;

const WORKER_SCRIPT = `
import { parentPort } from 'worker_threads';
import bcrypt from 'bcryptjs';

parentPort.on('message', async (job) => {
  try {
    if (job.op === 'hash') {
      const result = await bcrypt.hash(job.plain, job.rounds);
      parentPort.postMessage({ id: job.id, ok: true, result });
    } else if (job.op === 'compare') {
      const result = await bcrypt.compare(job.plain, job.hash);
      parentPort.postMessage({ id: job.id, ok: true, result });
    } else {
      parentPort.postMessage({ id: job.id, ok: false, error: 'Unknown op' });
    }
  } catch (err) {
    parentPort.postMessage({ id: job.id, ok: false, error: err?.message || 'bcrypt worker error' });
  }
});
`;

let nextJobId = 1;
const queue = [];
const workers = [];
const pendingByWorker = new Map();

const releaseIdleTimer = (entry) => {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
};

const scheduleIdleTermination = (entry) => {
  releaseIdleTimer(entry);
  entry.idleTimer = setTimeout(() => {
    const idx = workers.indexOf(entry);
    if (idx !== -1 && !entry.busy) {
      workers.splice(idx, 1);
      pendingByWorker.delete(entry);
      entry.worker.terminate().catch(() => {});
    }
  }, IDLE_TERMINATE_MS);
  if (typeof entry.idleTimer.unref === 'function') {
    entry.idleTimer.unref();
  }
};

const spawnWorkerEntry = () => {
  const worker = new Worker(WORKER_SCRIPT, { eval: true });
  const entry = { worker, busy: false, idleTimer: null };
  workers.push(entry);

  worker.on('message', (msg) => {
    const active = pendingByWorker.get(entry);
    pendingByWorker.delete(entry);
    entry.busy = false;
    // Allow parent process to exit naturally once worker is idle (attaching 'message' re-refs MessagePort)
    entry.worker.unref();
    scheduleIdleTermination(entry);

    if (active && active.id === msg.id) {
      if (msg.ok) active.resolve(msg.result);
      else active.reject(new Error(msg.error));
    }
    pumpQueue();
  });

  worker.on('error', (err) => {
    const active = pendingByWorker.get(entry);
    pendingByWorker.delete(entry);
    const idx = workers.indexOf(entry);
    if (idx !== -1) workers.splice(idx, 1);
    releaseIdleTimer(entry);
    if (active) active.reject(err);
    pumpQueue();
  });

  worker.on('exit', () => {
    const active = pendingByWorker.get(entry);
    pendingByWorker.delete(entry);
    const idx = workers.indexOf(entry);
    if (idx !== -1) workers.splice(idx, 1);
    releaseIdleTimer(entry);
    if (active) active.reject(new Error('Password worker exited unexpectedly.'));
    pumpQueue();
  });

  // Must run after attaching 'message' listener so idle workers never keep short-lived scripts alive
  worker.unref();

  return entry;
};

const pumpQueue = () => {
  if (queue.length === 0) return;

  let entry = workers.find((w) => !w.busy);
  if (!entry && workers.length < MAX_WORKERS) {
    entry = spawnWorkerEntry();
  }
  if (!entry) return;

  const job = queue.shift();
  releaseIdleTimer(entry);
  entry.busy = true;
  // Keep process alive while an active password hash/compare is in flight
  entry.worker.ref();
  pendingByWorker.set(entry, job);
  entry.worker.postMessage(job.payload);
};

const runInWorker = (payload) =>
  new Promise((resolve, reject) => {
    const id = nextJobId++;
    queue.push({ id, payload: { id, ...payload }, resolve, reject });
    pumpQueue();
  });

/** Hash a password off the main event loop using a bounded worker pool. */
export const hashPassword = async (plain, rounds = 12) => {
  try {
    return await runInWorker({ op: 'hash', plain, rounds });
  } catch {
    return bcrypt.hash(plain, rounds);
  }
};

/** Verify a password against a bcrypt hash off the main event loop. */
export const comparePassword = async (plain, hash) => {
  try {
    return await runInWorker({ op: 'compare', plain, hash });
  } catch {
    return bcrypt.compare(plain, hash);
  }
};

/** Terminate all idle/active password workers cleanly on explicit shutdown. */
export const shutdownPasswordPool = async () => {
  await Promise.all(
    [...workers].map((entry) => {
      releaseIdleTimer(entry);
      return entry.worker.terminate().catch(() => {});
    })
  );
};
