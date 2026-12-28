import * as timers from 'node:timers';
import type { DocumentDiff } from './diff';
import type { DocumentLimits } from './options';
import { PluginError } from './errors';

export type DiffComputation = (before: string, after: string, context: number, limits: DocumentLimits, signal: AbortSignal, refine?: boolean) => DocumentDiff | Promise<DocumentDiff>;
export interface DiffWorkerRequest {
  id: number;
  before: string;
  after: string;
  context: number;
  refine: boolean;
  limits: DocumentLimits;
}
export type DiffWorkerResponse = { id: number; diff: DocumentDiff } | { id: number; error: string };
export interface DiffWorkerHandle {
  postMessage(request: DiffWorkerRequest): void;
  onMessage(listener: (response: DiffWorkerResponse) => void): void;
  onError(listener: () => void): void;
  terminate(): void;
}

function browserWorker(source: string): DiffWorkerHandle {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  let worker: Worker;
  try { worker = new Worker(url, { type: 'module' }); }
  catch (error) { URL.revokeObjectURL(url); throw error; }
  return {
    postMessage: request => worker.postMessage(request),
    onMessage: listener => worker.addEventListener('message', (event: MessageEvent<DiffWorkerResponse>) => listener(event.data)),
    onError: listener => { worker.addEventListener('error', listener); worker.addEventListener('messageerror', listener); },
    terminate: () => { worker.terminate(); URL.revokeObjectURL(url); },
  };
}

interface Job {
  request: DiffWorkerRequest;
  signal: AbortSignal;
  resolve(diff: DocumentDiff): void;
  reject(error: Error): void;
  abort: () => void;
}

/** One owned worker, a cancellable queue, and no synchronous fallback. Source is bundled at build time. */
export class BackgroundDiff {
  private worker?: DiffWorkerHandle;
  private active?: Job;
  private queue: Job[] = [];
  private timer?: ReturnType<typeof timers.setTimeout>;
  private nextId = 0;
  private disposed = false;

  constructor(private readonly source: string, private readonly createWorker: (source: string) => DiffWorkerHandle = browserWorker,
    private readonly timeoutMs = 10_000) {}

  readonly compute: DiffComputation = (before, after, context, limits, signal, refine = true) => new Promise<DocumentDiff>((resolve, reject) => {
    if (this.disposed || signal.aborted) { reject(new DOMException('Cancelled', 'AbortError')); return; }
    const job: Job = {
      request: {
        id: ++this.nextId, before, after, context, refine,
        limits: { maxFileMiB: limits.maxFileMiB, maxLines: limits.maxLines, ignoreTablePadding: Boolean(limits.ignoreTablePadding) },
      },
      signal, resolve, reject,
      abort: () => {
        if (this.active === job) { this.stopWorker(); this.finish(undefined, new DOMException('Cancelled', 'AbortError')); }
        else { this.queue = this.queue.filter(item => item !== job); signal.removeEventListener('abort', job.abort); reject(new DOMException('Cancelled', 'AbortError')); }
      },
    };
    signal.addEventListener('abort', job.abort, { once: true });
    this.queue.push(job);
    this.start();
  });

  private start(): void {
    if (this.active || this.disposed) return;
    const job = this.active = this.queue.shift();
    if (!job) return;
    try {
      if (!this.worker) {
        // The script contains only our static compiled module, never note content.
        const worker = this.worker = this.createWorker(this.source);
        worker.onMessage((message: DiffWorkerResponse) => {
          if (this.worker !== worker || message.id !== this.active?.request.id) return;
          if ('error' in message) this.finish(undefined, new PluginError(message.error));
          else this.finish(message.diff);
        });
        const failed = () => {
          if (this.worker !== worker) return;
          this.stopWorker();
          this.finish(undefined, new PluginError('Background diff failed. Refresh and try again.'));
        };
        worker.onError(failed);
      }
      // Includes startup, result adaptation/transfer and the 5s diff budget.
      // Plugin-owned work must outlive individual popout windows.
      this.timer = timers.setTimeout(() => {
        this.stopWorker();
        this.finish(undefined, new PluginError('Diff calculation timed out. Reduce the document or change size and try again.'));
      }, this.timeoutMs);
      this.worker.postMessage(job.request);
    } catch {
      this.stopWorker();
      this.finish(undefined, new PluginError('Background diff failed. Refresh and try again.'));
    }
  }

  private finish(diff?: DocumentDiff, error?: Error): void {
    const job = this.active;
    if (!job) return;
    timers.clearTimeout(this.timer); this.timer = undefined;
    this.active = undefined;
    job.signal.removeEventListener('abort', job.abort);
    if (error) job.reject(error);
    else job.resolve(diff!);
    this.start();
  }

  private stopWorker(): void {
    const worker = this.worker;
    this.worker = undefined;
    worker?.terminate();
  }

  dispose(): void {
    this.disposed = true;
    this.stopWorker();
    this.finish(undefined, new DOMException('Cancelled', 'AbortError'));
    for (const job of this.queue) {
      job.signal.removeEventListener('abort', job.abort);
      job.reject(new DOMException('Cancelled', 'AbortError'));
    }
    this.queue = [];
  }
}
