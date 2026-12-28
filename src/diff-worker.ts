import { computeDiff } from './diff';
import { highlightHunks } from './inline-diff';
import { PluginError } from './errors';
import type { DiffWorkerRequest, DiffWorkerResponse } from './background-diff';

self.onmessage = (event: MessageEvent<DiffWorkerRequest>) => {
  const { id, before, after, context, limits } = event.data;
  let response: DiffWorkerResponse;
  try {
    const diff = computeDiff(before, after, context, limits, 5_000);
    // One structured clone keeps row identities shared by hunks, changes and highlight maps.
    if (event.data.refine) diff.highlights = highlightHunks(diff.hunks);
    response = { id, diff };
  } catch (error) {
    response = { id, error: error instanceof PluginError ? error.message : 'Unable to compute the diff.' };
  }
  self.postMessage(response);
};
