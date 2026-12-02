import crypto from 'node:crypto';
import { normalizeTrustedReferenceUrl } from './reference-url.mjs';
import {
  HttpError,
  normalizeRoutePath,
  sanitizeErrorMessage,
} from './store.mjs';

export const MAX_REFERENCE_URLS = 3;
export const ACTIVE_TASK_STATUSES = new Set(['queued', 'running']);

let taskSeq = 0;

export function generateTaskId(role) {
  taskSeq += 1;
  return `task-${role}-${Date.now().toString(36)}-${taskSeq}-${crypto.randomBytes(3).toString('hex')}`;
}

export function createTaskRecord({
  id,
  role,
  target,
  findingId,
  status = 'queued',
  startedAt,
  finishedAt,
  model,
  effort,
}) {
  const record = {
    id: id || generateTaskId(role),
    role,
    target: String(target || role),
    status,
  };
  if (findingId) record.findingId = String(findingId);
  if (startedAt) record.startedAt = startedAt;
  if (finishedAt) record.finishedAt = finishedAt;
  if (model) record.model = String(model);
  if (effort) record.effort = String(effort);
  return record;
}

export function clearStaleActiveTasks(draft, finishedAt = new Date().toISOString()) {
  if (!Array.isArray(draft.tasks)) {
    draft.tasks = [];
    return false;
  }
  let changed = false;
  for (const task of draft.tasks) {
    if (task && ACTIVE_TASK_STATUSES.has(task.status)) {
      task.status = 'interrupted';
      task.finishedAt = finishedAt;
      changed = true;
    }
  }
  return changed;
}

export async function markTaskFinished(store, jobId, taskId, status) {
  const finishedAt = new Date().toISOString();
  await store.updateJob(jobId, (draft) => {
    if (!Array.isArray(draft.tasks)) draft.tasks = [];
    const task = draft.tasks.find((t) => t.id === taskId);
    if (task) {
      task.status = status;
      task.finishedAt = finishedAt;
    }
  });
}

export async function runWorkerTask({
  store,
  jobId,
  taskId: existingTaskId = null,
  role,
  target,
  findingId = undefined,
  buildWorkerCtx,
  checkoutDir,
  localUrl,
  extraCtx = {},
  deferComplete = false,
  fn,
}) {
  const taskId = existingTaskId || generateTaskId(role);
  const startedAt = new Date().toISOString();

  await store.updateJob(jobId, (draft) => {
    if (!Array.isArray(draft.tasks)) draft.tasks = [];
    const existing = draft.tasks.find((t) => t.id === taskId);
    if (existing) {
      existing.status = 'running';
      existing.startedAt = startedAt;
      delete existing.finishedAt;
    } else {
      draft.tasks.push(
        createTaskRecord({
          id: taskId,
          role,
          target,
          findingId,
          status: 'running',
          startedAt,
        })
      );
    }
  });

  try {
    const ctx = await buildWorkerCtx(jobId, checkoutDir, localUrl, {
      taskId,
      role,
      ...extraCtx,
    });
    const result = await fn(ctx);
    if (!deferComplete) {
      await markTaskFinished(store, jobId, taskId, 'complete');
    }
    return result;
  } catch (err) {
    await markTaskFinished(store, jobId, taskId, 'error').catch(() => {});
    throw err;
  }
}

export function parseTrustedReferenceUrl(raw) {
  const result = normalizeTrustedReferenceUrl(raw);
  if (!result.valid) return null;
  return {
    url: result.url,
    source: result.source,
    defaultTitle: result.defaultTitle,
  };
}

export function validateReferenceUrlsInput(referenceUrls) {
  if (referenceUrls === undefined || referenceUrls === null) return [];
  if (!Array.isArray(referenceUrls)) {
    throw new HttpError(400, 'referenceUrls must be an array');
  }
  if (referenceUrls.length > MAX_REFERENCE_URLS) {
    throw new HttpError(400, `referenceUrls may contain at most ${MAX_REFERENCE_URLS} URLs`);
  }
  const seen = new Set();
  const out = [];
  for (const entry of referenceUrls) {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new HttpError(400, 'Each referenceUrls entry must be a non-empty https URL string');
    }
    const parsed = parseTrustedReferenceUrl(entry);
    if (!parsed) {
      throw new HttpError(
        400,
        'referenceUrls entries must be public https URLs on figma.com (/design/ or /community/file/), www.framer.com/community/gallery/, or www.awwwards.com/sites/'
      );
    }
    if (!seen.has(parsed.url)) {
      seen.add(parsed.url);
      out.push(parsed.url);
    }
  }
  return out;
}

export function normalizeOptionReferences(rawReferences) {
  if (!Array.isArray(rawReferences)) return undefined;
  const seen = new Set();
  const normalized = [];
  for (const item of rawReferences) {
    if (!item || typeof item !== 'object') continue;
    const parsed = parseTrustedReferenceUrl(item.url);
    if (!parsed || seen.has(parsed.url)) continue;
    seen.add(parsed.url);
    const title =
      typeof item.title === 'string' && item.title.trim()
        ? item.title.trim()
        : parsed.defaultTitle;
    const source =
      typeof item.source === 'string' && item.source.trim()
        ? item.source.trim()
        : parsed.source;
    const insight = typeof item.insight === 'string' ? item.insight.trim() : '';
    normalized.push({
      title,
      url: parsed.url,
      source,
      insight,
    });
  }
  return normalized;
}

export function isFindingDesignReady(job, meta, finding) {
  if (!finding || finding.referenceOnly) return false;
  const options = Array.isArray(finding.options) ? finding.options : [];
  if (options.length === 0) return false;
  if ((meta?.appendVariantsFor || []).includes(finding.id)) return false;
  if (job?.status === 'running') {
    return (meta?.variantsDone || []).includes(finding.id);
  }
  return true;
}

export function createAuditDesignCoordinator({
  jobId,
  store,
  workers,
  checkoutDir,
  localUrl,
  artifactsDir,
  remainingRoutes,
  initialFindingIds,
  maxAnalyzeConcurrency,
  maxDesignConcurrency,
  buildWorkerCtx,
  mergeAnalyzedFindings,
  normalizeOptions,
  isDefectsOnlyRoute,
  isResolvedFinding,
  isDisposed,
}) {
  const designQueue = [];
  const queuedOrActiveDesignIds = new Set();
  const pendingEnqueueOps = new Set();

  let activeAnalyzeCount = 0;
  let activeDesignCount = 0;
  let analyzersFinished = remainingRoutes.length === 0;
  let firstError = null;
  let closing = false;
  let drainWaiters = [];
  let settleWaiters = [];

  function recordError(err) {
    if (!firstError) firstError = err;
  }

  function isDrained() {
    return (
      analyzersFinished &&
      activeAnalyzeCount === 0 &&
      activeDesignCount === 0 &&
      designQueue.length === 0 &&
      pendingEnqueueOps.size === 0
    );
  }

  function isFullySettled() {
    return (
      activeAnalyzeCount === 0 &&
      activeDesignCount === 0 &&
      pendingEnqueueOps.size === 0
    );
  }

  function notifyWaiters() {
    if (isFullySettled() && settleWaiters.length > 0) {
      const list = settleWaiters;
      settleWaiters = [];
      for (const resolve of list) resolve();
    }
    if (
      (isDrained() || ((firstError || isDisposed()) && isFullySettled())) &&
      drainWaiters.length > 0
    ) {
      const list = drainWaiters;
      drainWaiters = [];
      for (const resolve of list) resolve();
    }
  }

  function waitForDrain() {
    if (isDrained() || ((firstError || isDisposed()) && isFullySettled())) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      drainWaiters.push(resolve);
    });
  }

  function waitForAllSettled() {
    if (isFullySettled()) return Promise.resolve();
    return new Promise((resolve) => {
      settleWaiters.push(resolve);
    });
  }

  async function runSingleDesigner({ findingId, taskId }) {
    const freshJob = await store.getJob(jobId);
    const freshMeta = await store.getMeta(jobId);
    const targetFinding = (freshJob?.findings || []).find((f) => f.id === findingId);
    if (
      !targetFinding ||
      isResolvedFinding(targetFinding) ||
      targetFinding.status === 'approved' ||
      targetFinding.status === 'escalated' ||
      (freshMeta.variantsDone || []).includes(targetFinding.id)
    ) {
      await markTaskFinished(store, jobId, taskId, 'interrupted');
      return;
    }

    const findingSnapshot = structuredClone(targetFinding);
    const rawOptions = await runWorkerTask({
      store,
      jobId,
      taskId,
      role: 'variants',
      target: targetFinding.section || targetFinding.id,
      findingId: targetFinding.id,
      buildWorkerCtx,
      checkoutDir,
      localUrl,
      deferComplete: true,
      fn: (ctx) => workers.variants(ctx, findingSnapshot),
    });

    const finishedAt = new Date().toISOString();
    try {
      await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
        const target = (draftJob.findings || []).find((f) => f.id === targetFinding.id);
        if (target) {
          const appendMode = (draftMeta.appendVariantsFor || []).includes(target.id);
          const existingOpts = appendMode ? target.options || [] : [];
          const newOpts = normalizeOptions(rawOptions, artifactsDir, existingOpts);
          target.options = appendMode ? [...existingOpts, ...newOpts] : newOpts;
          if (!draftMeta.variantsDone.includes(target.id)) {
            draftMeta.variantsDone.push(target.id);
          }
          draftMeta.appendVariantsFor = (draftMeta.appendVariantsFor || []).filter(
            (id) => id !== target.id
          );
        }
        const task = (draftJob.tasks || []).find((t) => t.id === taskId);
        if (task) {
          task.status = 'complete';
          task.finishedAt = finishedAt;
        }
      });
    } catch (err) {
      await markTaskFinished(store, jobId, taskId, 'error').catch(() => {});
      throw err;
    }
  }

  function pumpDesigners() {
    while (
      !firstError &&
      !isDisposed() &&
      !closing &&
      activeDesignCount < maxDesignConcurrency &&
      designQueue.length > 0
    ) {
      const item = designQueue.shift();
      activeDesignCount++;
      runSingleDesigner(item)
        .catch((err) => {
          recordError(err);
        })
        .finally(() => {
          activeDesignCount--;
          queuedOrActiveDesignIds.delete(item.findingId);
          if (!firstError && !isDisposed() && !closing) {
            pumpDesigners();
          }
          notifyWaiters();
        });
    }
    notifyWaiters();
  }

  async function enqueueFindingIds(candidateIds) {
    if (!Array.isArray(candidateIds) || candidateIds.length === 0) return;
    if (firstError || isDisposed() || closing) return;

    const idSet = new Set(candidateIds);
    const op = (async () => {
      const newlyQueued = [];
      await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
        if (!Array.isArray(draftJob.tasks)) draftJob.tasks = [];
        for (const f of draftJob.findings || []) {
          if (!idSet.has(f.id)) continue;
          if (
            isResolvedFinding(f) ||
            f.status === 'approved' ||
            f.status === 'escalated' ||
            (draftMeta.variantsDone || []).includes(f.id) ||
            queuedOrActiveDesignIds.has(f.id)
          ) {
            continue;
          }
          queuedOrActiveDesignIds.add(f.id);
          const taskId = generateTaskId('variants');
          draftJob.tasks.push(
            createTaskRecord({
              id: taskId,
              role: 'variants',
              target: f.section || f.id,
              findingId: f.id,
              status: 'queued',
            })
          );
          newlyQueued.push({ findingId: f.id, taskId });
        }
      });

      if (newlyQueued.length === 0) return;

      if (firstError || isDisposed() || closing) {
        for (const item of newlyQueued) {
          queuedOrActiveDesignIds.delete(item.findingId);
        }
        await store
          .updateJob(jobId, (draft) => {
            const now = new Date().toISOString();
            for (const item of newlyQueued) {
              const task = (draft.tasks || []).find((t) => t.id === item.taskId);
              if (task && ACTIVE_TASK_STATUSES.has(task.status)) {
                task.status = 'interrupted';
                task.finishedAt = now;
              }
            }
          })
          .catch(() => {});
        return;
      }

      for (const item of newlyQueued) {
        designQueue.push(item);
      }
      pumpDesigners();
    })();

    pendingEnqueueOps.add(op);
    try {
      await op;
    } finally {
      pendingEnqueueOps.delete(op);
      notifyWaiters();
    }
  }

  async function runAnalyzers() {
    if (remainingRoutes.length === 0) {
      analyzersFinished = true;
      notifyWaiters();
      return;
    }

    const routeWorkItems = remainingRoutes.map((route) => ({
      route,
      taskId: generateTaskId('analyze'),
    }));

    await store.updateJob(jobId, (draft) => {
      if (!Array.isArray(draft.tasks)) draft.tasks = [];
      for (const item of routeWorkItems) {
        draft.tasks.push(
          createTaskRecord({
            id: item.taskId,
            role: 'analyze',
            target: item.route.path,
            status: 'queued',
          })
        );
      }
    });

    let cursor = 0;
    const workerLoop = async () => {
      while (true) {
        if (firstError || isDisposed()) return;
        const idx = cursor++;
        if (idx >= routeWorkItems.length) return;
        const { route, taskId } = routeWorkItems[idx];

        const defectsOnly = isDefectsOnlyRoute(route);
        const baselineNote = route.status === 'error' ? undefined : route.note;
        let onFindingsCalled = false;

        activeAnalyzeCount++;
        try {
          await store.updateJob(jobId, (draft) => {
            const target = (draft.routes || []).find((r) => r.path === route.path);
            if (target) {
              target.status = 'analyzing';
              if (route.status === 'error') {
                delete target.note;
              }
            }
          });

          const onFindings = async (findingsArray) => {
            if (!Array.isArray(findingsArray)) {
              throw new Error(
                `onFindings for route "${route.path}" must receive an array of findings`
              );
            }
            onFindingsCalled = true;
            if (findingsArray.length === 0 || firstError || isDisposed()) return;

            let touchedIds = [];
            await store.updateJobAndMeta(jobId, (draftJob) => {
              const defectsRoutePaths = new Set(
                (draftJob.routes || [])
                  .filter((r) => isDefectsOnlyRoute(r) || (r.path === route.path && defectsOnly))
                  .map((r) => normalizeRoutePath(r.path))
              );
              touchedIds = mergeAnalyzedFindings(
                draftJob.findings,
                findingsArray,
                route.path,
                artifactsDir,
                { defectsOnly, defectsRoutePaths }
              );
            });

            if (touchedIds.length > 0 && !firstError && !isDisposed()) {
              await enqueueFindingIds(touchedIds);
            }
          };

          const rawFindings = await runWorkerTask({
            store,
            jobId,
            taskId,
            role: 'analyze',
            target: route.path,
            buildWorkerCtx,
            checkoutDir,
            localUrl,
            extraCtx: { onFindings },
            deferComplete: true,
            fn: (ctx) => workers.analyze(ctx, { ...route }),
          });

          const finalFindings =
            rawFindings === undefined && onFindingsCalled ? [] : rawFindings;
          if (!Array.isArray(finalFindings)) {
            throw new Error(
              `Analyze worker for route "${route.path}" must return an array of findings`
            );
          }

          let touchedIds = [];
          const finishedAt = new Date().toISOString();
          await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
            if (finalFindings.length > 0) {
              const defectsRoutePaths = new Set(
                (draftJob.routes || [])
                  .filter((r) => isDefectsOnlyRoute(r) || (r.path === route.path && defectsOnly))
                  .map((r) => normalizeRoutePath(r.path))
              );
              touchedIds = mergeAnalyzedFindings(
                draftJob.findings,
                finalFindings,
                route.path,
                artifactsDir,
                { defectsOnly, defectsRoutePaths }
              );
            }
            const target = (draftJob.routes || []).find((r) => r.path === route.path);
            if (target) {
              target.status = defectsOnly ? 'defects-analyzed' : 'analyzed';
              if (baselineNote !== undefined) {
                target.note = baselineNote;
              }
            }
            if (!draftMeta.analyzedRoutes.includes(route.path)) {
              draftMeta.analyzedRoutes.push(route.path);
            }
            const task = (draftJob.tasks || []).find((t) => t.id === taskId);
            if (task) {
              task.status = 'complete';
              task.finishedAt = finishedAt;
            }
          });

          if (touchedIds.length > 0 && !firstError && !isDisposed()) {
            await enqueueFindingIds(touchedIds);
          }
        } catch (err) {
          const message = sanitizeErrorMessage(err);
          const finishedAt = new Date().toISOString();
          await store
            .updateJob(jobId, (draft) => {
              const target = (draft.routes || []).find((r) => r.path === route.path);
              if (target) {
                target.status = 'error';
                target.note = baselineNote ? `${baselineNote} | Error: ${message}` : message;
              }
              const task = (draft.tasks || []).find((t) => t.id === taskId);
              if (task && task.status !== 'error') {
                task.status = 'error';
                task.finishedAt = finishedAt;
              }
            })
            .catch(() => {});
          recordError(new Error(`Analyze failed on route "${route.path}": ${message}`));
        } finally {
          activeAnalyzeCount--;
          notifyWaiters();
        }
      }
    };

    const poolSize = Math.min(maxAnalyzeConcurrency, routeWorkItems.length);
    await Promise.all(Array.from({ length: poolSize }, () => workerLoop()));

    analyzersFinished = true;
    if (!firstError && !isDisposed() && (activeDesignCount > 0 || designQueue.length > 0)) {
      await store
        .updateJob(jobId, (draft) => {
          if (draft.status === 'running' && draft.stage === 'analyze') {
            draft.stage = 'variants';
          }
        })
        .catch(() => {});
    }
    notifyWaiters();
  }

  async function run() {
    await store.updateJob(jobId, (draft) => {
      draft.stage = remainingRoutes.length > 0 ? 'analyze' : 'variants';
    });

    const initialEnqueuePromise =
      initialFindingIds.length > 0 ? enqueueFindingIds(initialFindingIds) : Promise.resolve();
    const analyzersPromise = runAnalyzers();

    await Promise.all([initialEnqueuePromise, analyzersPromise]);

    while (true) {
      await waitForDrain();

      if (firstError) {
        await waitForAllSettled();
        await store
          .updateJob(jobId, (draft) => {
            clearStaleActiveTasks(draft);
          })
          .catch(() => {});
        throw firstError;
      }

      if (isDisposed()) {
        await waitForAllSettled();
        await store
          .updateJob(jobId, (draft) => {
            clearStaleActiveTasks(draft);
          })
          .catch(() => {});
        return { disposed: true };
      }

      let moreDesignIds = [];
      let nextStage = 'diff';
      await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
        const needingVariants = (draftJob.findings || []).filter(
          (f) =>
            !isResolvedFinding(f) &&
            f.status !== 'approved' &&
            f.status !== 'escalated' &&
            !(draftMeta.variantsDone || []).includes(f.id)
        );
        if (needingVariants.length > 0) {
          moreDesignIds = needingVariants.map((f) => f.id);
          draftJob.stage = 'variants';
          return;
        }
        clearStaleActiveTasks(draftJob);
        const hasApproved = (draftJob.findings || []).some((f) => f.status === 'approved');
        nextStage = hasApproved ? 'implement' : 'diff';
        draftJob.stage = nextStage;
      });

      if (moreDesignIds.length > 0) {
        await enqueueFindingIds(moreDesignIds);
        continue;
      }

      closing = true;
      return { nextStage };
    }
  }

  return {
    run,
    enqueueFindingIds,
  };
}
