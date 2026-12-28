import { explainInference, groqEnabled } from '../groq.js';
import { safeEvidenceText } from '../evidence.js';
import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { generateTrace, inferTrace, selectExperiment, runBenchmarks } from '../../simulation/index.js';
import { DatabaseOperationError } from '../../db/errors.js';
import { normalizeImport, IMPORT_LIMITS } from '../observations.js';
import { ApiError, RequestValidationError, ResourceNotFoundError } from '../errors.js';
import { recordAudit } from '../audit.js';
import { resolveClientIp } from '../security.js';
import { createAuthRouter } from './auth.js';
import { performOneShotInspection, performControlledObservationRun, OBSERVATION_COMPLETE_REASON, OBSERVATION_SOCKET_TIMEOUT_MS } from '../inspection/inspector.js';
import { generateClientPolicy, restoreClientPolicy } from '../../simulation/client-policy.js';
import { buildObservableTrace } from '../../simulation/observable-trace.js';
import { simulatePolicy } from '../../simulation/policy-simulator.js';
import {
  API_LIMITS,
  countSearchCandidates,
  requireObject,
  requireOnlyKeys,
  requireTrace,
  validateApiOperation,
  validateSimulationRequest,
} from '../validation.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireRepository(repository) {
  if (!repository) throw new DatabaseOperationError();
  return repository;
}

function fingerprint(trace) {
  return createHash('sha256').update(JSON.stringify(buildObservableTrace(trace))).digest('hex');
}

function validateId(value) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new RequestValidationError('id must be a UUID');
  return value;
}

function requireVerifiedOperator(request, _response, next) {
  if (request.user.emailVerified !== true) {
    return next(new ApiError(403, 'EMAIL_VERIFICATION_REQUIRED', 'Verify your email before starting active inspection'));
  }
  return next();
}

async function auditInspection(repository, request, action, run) {
  let details;
  try {
    const result = await run();
    const stopped = result.stopReason && result.stopReason !== OBSERVATION_COMPLETE_REASON;
    details = { outcome: stopped ? 'stopped' : 'completed' };
    return result;
  } catch (error) {
    const apiError = error instanceof ApiError;
    details = {
      outcome: error?.name === 'AbortError' ? 'cancelled' : apiError && error.status < 500 ? 'rejected' : 'failed',
      ...(apiError ? { code: error.code } : {}),
    };
    throw error;
  } finally {
    await recordAudit(repository, {
      action,
      userId: request.user.id,
      ipAddress: resolveClientIp(request),
      details,
    });
  }
}

function validateBenchmarkLimit(value) {
  if (value === undefined) return 20;
  if (typeof value !== 'string' || !/^[0-9]{1,3}$/.test(value)) throw new RequestValidationError('limit must be an integer from 1 through 100');
  const limit = Number(value);
  if (limit < 1 || limit > API_LIMITS.maxBenchmarkListLimit) throw new RequestValidationError('limit must be an integer from 1 through 100');
  return limit;
}

function validateExperimentBody(body) {
  requireObject(body, 'body');
  requireOnlyKeys(body, ['trace', 'searchSpace', 'inferenceResult', 'options'], 'body');
  if (!Object.hasOwn(body, 'trace')) throw new RequestValidationError('trace is required');
  const hasSpace = Object.hasOwn(body, 'searchSpace');
  const hasResult = Object.hasOwn(body, 'inferenceResult');
  if (hasSpace === hasResult) throw new RequestValidationError('Provide exactly one of searchSpace or inferenceResult');
  if (hasResult) {
    requireObject(body.inferenceResult, 'inferenceResult');
    requireOnlyKeys(body.inferenceResult, [
      'observationCount', 'candidateCount', 'candidateRequestEvaluations', 'ranking', 'bestCandidates', 'ambiguity', 'limits',
    ], 'inferenceResult');
    if (!Array.isArray(body.inferenceResult.ranking)) throw new RequestValidationError('inferenceResult.ranking must be an array');
  }
  if (body.options !== undefined) {
    requireObject(body.options, 'options');
    requireOnlyKeys(body.options, [
      'maxMismatchDelta', 'maxCandidates', 'maxSchedules', 'requestsPerSchedule', 'steadySpacingMs',
      'boundaryEpsilonMs', 'maxCandidateRequestEvaluations', 'maxFollowUpDurationMs',
    ], 'options');
    for (const [field, maximum] of Object.entries({
      maxCandidates: API_LIMITS.maxExperimentCandidates,
      maxSchedules: API_LIMITS.maxExperimentSchedules,
      requestsPerSchedule: API_LIMITS.maxExperimentRequestsPerSchedule,
      maxCandidateRequestEvaluations: API_LIMITS.maxExperimentEvaluations,
    })) {
      if (body.options[field] !== undefined && body.options[field] > maximum) {
        throw new RequestValidationError(`options.${field} cannot exceed ${maximum}`);
      }
    }
  }
}

export function createV1Router({ repository, benchmarkRunner = runBenchmarks, authMiddleware, allowedOrigins = [], frontendOrigin = null, publicOrigin = null, emailService = null, scheduleAuthEmail = null, accessMode } = {}) {
  const router = Router();

  if (authMiddleware && repository) {
    router.use('/auth', createAuthRouter({
      repository,
      authMiddleware,
      allowedOrigins,
      frontendOrigin,
      publicOrigin,
      emailService,
      scheduleAuthEmail,
    }));
  }

  const requireUser = authMiddleware ? authMiddleware.requireAuth : (req, _res, next) => {
    if (!req.user) {
      return next(new ApiError(401, 'UNAUTHORIZED', 'Authentication required to access this resource'));
    }
    next();
  };

  // --- API Profiles (Private & User-Isolated) ---
  router.post('/api-profiles', requireUser, async (request, response) => {
    requireObject(request.body, 'body');
    const allowedKeys = ['name', 'baseUrl', 'notes', 'authAck'];
    const extra = Object.keys(request.body).filter((key) => !allowedKeys.includes(key));
    if (extra.length > 0) throw new RequestValidationError(`body contains unsupported field(s): ${extra.join(', ')}`);
    const { name, baseUrl = null, notes = null, authAck = false } = request.body;
    if (typeof authAck !== 'boolean') throw new RequestValidationError('authAck must be a boolean');
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) throw new RequestValidationError('name must contain 1 through 120 characters');
    if (baseUrl !== null && (typeof baseUrl !== 'string' || baseUrl.length > 2048)) throw new RequestValidationError('baseUrl must be text up to 2048 characters');
    if (notes !== null && (typeof notes !== 'string' || notes.length > 2000)) throw new RequestValidationError('notes must be text up to 2000 characters');
    if (baseUrl) {
      let parsed;
      try { parsed = new URL(baseUrl); } catch { throw new RequestValidationError('baseUrl must be an absolute HTTP or HTTPS URL'); }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new RequestValidationError('baseUrl must not contain credentials, query parameters, or fragments');
    }
    if (notes && !safeEvidenceText(notes, 2000, { multiline: true })) {
      throw new RequestValidationError('notes must not contain credentials, secret values or control characters');
    }
    const profile = await requireRepository(repository).createApiProfile({
      id: randomUUID(),
      userId: request.user.id,
      name: name.trim(),
      baseUrl,
      notes,
      authAck: Boolean(authAck),
    });
    response.status(201).json(profile);
  });

  router.get('/api-profiles', requireUser, async (request, response) => {
    const items = await requireRepository(repository).listApiProfiles({ userId: request.user.id });
    response.json({ items });
  });

  router.get('/api-profiles/:id', requireUser, async (request, response) => {
    const id = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(id);
    if (!profile || profile.userId !== request.user.id) {
      throw new ResourceNotFoundError();
    }
    const imports = await requireRepository(repository).listObservationImports(profile.id);
    const inspections = repository.listInspectionSnapshots ? await repository.listInspectionSnapshots(profile.id) : [];
    response.json({ ...profile, imports, inspections });
  });

  router.delete('/api-profiles/:id', requireUser, async (request, response) => {
    const id = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(id);
    if (!profile || profile.userId !== request.user.id) {
      throw new ResourceNotFoundError();
    }
    await requireRepository(repository).deleteApiProfile(id, { userId: request.user.id });
    response.json({ success: true, message: 'API Profile deleted successfully' });
  });

  router.post('/api-profiles/:id/inspect', requireUser, requireVerifiedOperator, async (request, response) => {
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['authAck'], 'body');
    const id = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(id);
    if (!profile || profile.userId !== request.user.id) {
      throw new ResourceNotFoundError();
    }
    const authAck = request.body.authAck;
    if (authAck !== true) {
      throw new ApiError(400, 'AUTHORIZATION_ACK_REQUIRED', 'Operator authorization acknowledgement is required before inspection');
    }
    if (!profile.base_url) {
      throw new ApiError(400, 'NO_BASE_URL', 'Profile does not have a registered base URL to inspect');
    }
    const snapshot = await auditInspection(repository, request, 'inspection.one_shot', () => performOneShotInspection(repository, {
      profileId: id,
      userId: request.user.id,
      targetUrl: profile.base_url,
      authAck,
      accessMode,
    }));
    response.status(201).json(snapshot);
  });

  router.post('/api-profiles/:id/observe', requireUser, requireVerifiedOperator, async (request, response) => {
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['authAck', 'requestCount', 'interArrivalMs'], 'body');
    const id = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(id);
    if (!profile || profile.userId !== request.user.id) {
      throw new ResourceNotFoundError();
    }
    const authAck = request.body.authAck;
    if (authAck !== true) {
      throw new ApiError(400, 'AUTHORIZATION_ACK_REQUIRED', 'Operator authorization acknowledgement is required before observation run');
    }
    if (!profile.base_url) {
      throw new ApiError(400, 'NO_BASE_URL', 'Profile does not have a registered base URL to observe');
    }
    const controller = new AbortController();
    // The inbound body has already completed. A premature response close is
    // what signals loss of the client during the observation.
    const onClose = () => { if (!response.writableFinished) controller.abort(); };
    response.once('close', onClose);
    if (response.destroyed) onClose();
    response.setTimeout?.(OBSERVATION_SOCKET_TIMEOUT_MS);
    try {
      const result = await auditInspection(repository, request, 'inspection.observation', () => performControlledObservationRun(repository, {
        profileId: id,
        userId: request.user.id,
        targetUrl: profile.base_url,
        authAck,
        requestCount: request.body?.requestCount ?? 5,
        interArrivalMs: request.body?.interArrivalMs ?? 2000,
        signal: controller.signal,
        accessMode,
      }));
      if (!controller.signal.aborted) response.status(201).json(result);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      response.off('close', onClose);
    }
  });

  router.get('/api-profiles/:id/inspections', requireUser, async (request, response) => {
    const id = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(id);
    if (!profile || profile.userId !== request.user.id) {
      throw new ResourceNotFoundError();
    }
    const snapshots = repository.listInspectionSnapshots ? await repository.listInspectionSnapshots(id) : [];
    response.json({ items: snapshots });
  });

  router.post('/api-profiles/:id/policy', requireUser, async (request, response) => {
    const id = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(id);
    if (!profile || profile.userId !== request.user.id) {
      throw new ResourceNotFoundError();
    }
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['inferenceId', 'importId'], 'body');
    const { inferenceId, importId } = request.body;
    if ((inferenceId === undefined) !== (importId === undefined)) {
      throw new RequestValidationError('inferenceId and importId must be provided together');
    }
    let inferenceResult = null;
    if (inferenceId !== undefined) {
      const [inference, imported] = await Promise.all([
        repository.getInference(validateId(inferenceId), request.user.id),
        repository.getObservationImport(validateId(importId)),
      ]);
      if (!imported || imported.profile_id !== id || !inference) throw new ResourceNotFoundError();
      if (fingerprint(buildObservableTrace(imported.trace)) !== inference.trace_hash) {
        throw new RequestValidationError('Inference trace does not match the selected observation import');
      }
      inferenceResult = inference.result;
    }
    const snapshots = repository.listInspectionSnapshots ? await repository.listInspectionSnapshots(id, { limit: 1 }) : [];
    const latestSnapshot = snapshots[0] ?? null;
    const policy = validateApiOperation(() => generateClientPolicy({
      profile,
      inferenceResult,
      latestSnapshot,
      generatedAt: new Date().toISOString(),
    }));
    if (repository.saveClientPolicy) {
      await repository.saveClientPolicy({
        id: randomUUID(),
        profileId: id,
        userId: request.user.id,
        recommendations: policy.recommendations,
        exportJson: policy.exportJson,
        markdownReport: policy.markdownReport,
      });
    }
    response.status(201).json(policy);
  });

  router.get('/api-profiles/:id/policy', requireUser, async (request, response) => {
    const id = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(id);
    if (!profile || profile.userId !== request.user.id) {
      throw new ResourceNotFoundError();
    }
    const policy = repository.getClientPolicy ? await repository.getClientPolicy(id) : null;
    if (!policy) throw new ResourceNotFoundError();
    let restored;
    try {
      restored = restoreClientPolicy(policy);
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
      throw new ApiError(503, 'SAVED_POLICY_INVALID', 'The saved policy is invalid. Generate a new policy to continue.');
    }
    response.json(restored);
  });

  router.post('/api-profiles/:id/simulate-policy', requireUser, async (request, response) => {
    const id = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(id);
    if (!profile || profile.userId !== request.user.id) {
      throw new ResourceNotFoundError();
    }
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['model', 'parameters', 'policy', 'workload'], 'body');
    const simulation = validateApiOperation(() => simulatePolicy(request.body));
    response.json(simulation);
  });

  router.post('/api-profiles/compare', requireUser, async (request, response) => {
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['profileIdA', 'profileIdB'], 'body');
    const profileIdA = validateId(request.body.profileIdA);
    const profileIdB = validateId(request.body.profileIdB);
    const repo = requireRepository(repository);
    const [profileA, profileB] = await Promise.all([
      repo.getApiProfile(profileIdA),
      repo.getApiProfile(profileIdB),
    ]);
    if (!profileA || !profileB) throw new ResourceNotFoundError('One or both profiles not found');
    if (profileA.userId !== request.user.id || profileB.userId !== request.user.id) {
      throw new ResourceNotFoundError('One or both profiles not found');
    }
    const [importCountA, importCountB, snapshotsA, snapshotsB, policyA, policyB] = await Promise.all([
      repo.countObservationImports(profileIdA),
      repo.countObservationImports(profileIdB),
      repo.listInspectionSnapshots ? repo.listInspectionSnapshots(profileIdA, { limit: 1 }) : Promise.resolve([]),
      repo.listInspectionSnapshots ? repo.listInspectionSnapshots(profileIdB, { limit: 1 }) : Promise.resolve([]),
      repo.getClientPolicy ? repo.getClientPolicy(profileIdA) : Promise.resolve(null),
      repo.getClientPolicy ? repo.getClientPolicy(profileIdB) : Promise.resolve(null),
    ]);
    response.json({
      profileA: {
        profile: profileA,
        latestSnapshot: snapshotsA[0] ?? null,
        importCount: importCountA,
        policy: policyA ?? null,
      },
      profileB: {
        profile: profileB,
        latestSnapshot: snapshotsB[0] ?? null,
        importCount: importCountB,
        policy: policyB ?? null,
      },
    });
  });

  router.post('/api-profiles/:id/imports', requireUser, async (request, response) => {
    const profileId = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(profileId);
    if (!profile || profile.userId !== request.user.id) throw new ResourceNotFoundError();
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['format', 'content', 'mapping', 'statusMapping'], 'body');
    if (!['csv', 'json'].includes(request.body.format)) throw new RequestValidationError('format must be csv or json');
    const imported = normalizeImport(request.body.content, { format: request.body.format, mapping: request.body.mapping, statusMapping: request.body.statusMapping });
    requireTrace(imported.trace, API_LIMITS.maxInferenceObservations);
    const record = await requireRepository(repository).createObservationImport({ id: randomUUID(), profileId, format: request.body.format, ...imported });
    response.status(201).json({ ...record, trace: imported.trace, records: imported.records, safety: { maxBytes: IMPORT_LIMITS.maxBytes, maxRecords: IMPORT_LIMITS.maxRecords, registeredUrlContacted: false } });
  });

  router.post('/api-profiles/:id/import-preview', requireUser, async (request, response) => {
    const profileId = validateId(request.params.id);
    const profile = await requireRepository(repository).getApiProfile(profileId);
    if (!profile || profile.userId !== request.user.id) throw new ResourceNotFoundError();
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['format', 'content', 'mapping', 'statusMapping'], 'body');
    if (!['csv', 'json'].includes(request.body.format)) throw new RequestValidationError('format must be csv or json');
    const imported = normalizeImport(request.body.content, { format: request.body.format, mapping: request.body.mapping, statusMapping: request.body.statusMapping });
    requireTrace(imported.trace, API_LIMITS.maxInferenceObservations);
    response.json({ ...imported, safety: { registeredUrlContacted: false } });
  });

  router.get('/observation-imports/:id', requireUser, async (request, response) => {
    const imported = await requireRepository(repository).getObservationImport(validateId(request.params.id));
    if (!imported) throw new ResourceNotFoundError();
    const profile = await requireRepository(repository).getApiProfile(imported.profile_id);
    if (!profile || profile.userId !== request.user.id) throw new ResourceNotFoundError();
    response.json(imported);
  });

  router.delete('/observation-imports/:id', requireUser, async (request, response) => {
    const id = validateId(request.params.id);
    const imported = await requireRepository(repository).getObservationImport(id);
    if (!imported) throw new ResourceNotFoundError();
    const profile = await requireRepository(repository).getApiProfile(imported.profile_id);
    if (!profile || profile.userId !== request.user.id) throw new ResourceNotFoundError();
    if (!await requireRepository(repository).deleteObservationImport(id, profile.id)) throw new ResourceNotFoundError();
    response.status(204).end();
  });

  router.post('/simulations', requireUser, async (request, response) => {
    validateSimulationRequest(request.body);
    const trace = validateApiOperation(() => generateTrace(request.body));
    const id = randomUUID();
    const stored = await requireRepository(repository).createSimulation({
      id,
      userId: request.user.id,
      model: request.body.model,
      parameters: request.body.parameters,
      trace,
    });
    response.status(201).json({ id: stored.id, createdAt: stored.createdAt, configuration: {
      model: request.body.model,
      parameters: request.body.parameters,
    }, trace });
  });

  router.post('/inference', requireUser, async (request, response) => {
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['trace', 'searchSpace'], 'body');
    requireTrace(request.body.trace, API_LIMITS.maxInferenceObservations);
    const candidateCount = countSearchCandidates(request.body.searchSpace, API_LIMITS.maxInferenceCandidates);
    if (candidateCount * request.body.trace.observations.length > API_LIMITS.maxInferenceEvaluations) {
      throw new RequestValidationError(`Inference exceeds ${API_LIMITS.maxInferenceEvaluations} candidate-request evaluations`);
    }
    const result = validateApiOperation(() => inferTrace({
      trace: request.body.trace,
      searchSpace: request.body.searchSpace,
      limits: {
        maxCandidates: API_LIMITS.maxInferenceCandidates,
        maxResultCandidates: API_LIMITS.maxInferenceCandidates,
        maxObservations: API_LIMITS.maxInferenceObservations,
        maxCandidateRequestEvaluations: API_LIMITS.maxInferenceEvaluations,
        maxPredictedOutcomes: API_LIMITS.maxInferenceEvaluations,
      },
    }));
    const stored = await requireRepository(repository).createInference({
      id: randomUUID(),
      userId: request.user.id,
      traceHash: fingerprint(request.body.trace),
      candidateCount: result.candidateCount,
      evaluationCount: result.candidateRequestEvaluations,
      result,
    });
    response.status(201).json({ ...stored, traceHash: fingerprint(request.body.trace), result, aiAvailable: groqEnabled() });
  });

  router.post('/inference/explain', requireUser, async (request, response) => {
    requireObject(request.body, 'body');
    requireOnlyKeys(request.body, ['id'], 'body');
    const record = await requireRepository(repository).getInference(validateId(request.body.id), request.user.id);
    if (!record) throw new ResourceNotFoundError();
    response.set('Cache-Control', 'no-store').json({ explanation: await explainInference(record.result) });
  });

  router.post('/experiments', requireUser, async (request, response) => {
    validateExperimentBody(request.body);
    requireTrace(request.body.trace, API_LIMITS.maxInferenceObservations);
    if (request.body.searchSpace) countSearchCandidates(request.body.searchSpace, API_LIMITS.maxExperimentCandidates);
    if (request.body.inferenceResult?.ranking.length > API_LIMITS.maxExperimentCandidates) {
      throw new RequestValidationError(`inferenceResult.ranking cannot exceed ${API_LIMITS.maxExperimentCandidates} candidates`);
    }
    const defaults = {
      maxCandidates: API_LIMITS.maxExperimentCandidates,
      maxSchedules: API_LIMITS.maxExperimentSchedules,
      requestsPerSchedule: 4,
      maxCandidateRequestEvaluations: API_LIMITS.maxExperimentEvaluations,
    };
    const result = validateApiOperation(() => selectExperiment({
      trace: request.body.trace,
      ...(request.body.searchSpace ? { searchSpace: request.body.searchSpace } : { inferenceResult: request.body.inferenceResult }),
      options: { ...defaults, ...request.body.options },
    }));
    const stored = await requireRepository(repository).createExperiment({
      id: randomUUID(),
      userId: request.user.id,
      traceHash: fingerprint(request.body.trace),
      candidateCount: result.candidateCount,
      evaluationCount: result.candidateRequestEvaluations,
      result,
    });
    response.status(201).json({ ...stored, traceHash: fingerprint(request.body.trace), result });
  });

  router.post('/benchmarks', requireUser, async (request, response) => {
    if (request.body !== undefined) {
      requireObject(request.body, 'body');
      requireOnlyKeys(request.body, [], 'body');
    }
    const result = await benchmarkRunner();
    const stored = await requireRepository(repository).createBenchmark({
      id: randomUUID(),
      userId: request.user.id,
      seed: result.seed,
      summary: result.summary,
      trialCount: result.summary.trialCount,
    });
    response.status(201).json({ ...stored, result });
  });

  router.get('/benchmarks', requireUser, async (request, response) => {
    const queryKeys = Object.keys(request.query);
    if (queryKeys.some((key) => key !== 'limit')) throw new RequestValidationError('Only the limit query parameter is supported');
    const limit = validateBenchmarkLimit(request.query.limit);
    const items = await requireRepository(repository).listBenchmarks(limit, request.user.id);
    response.json({ items, limit });
  });

  router.get('/simulations/:id', requireUser, async (request, response) => {
    const record = await requireRepository(repository).getSimulation(validateId(request.params.id), request.user.id);
    if (!record) throw new ResourceNotFoundError();
    response.json(record);
  });

  router.get('/inference/:id', requireUser, async (request, response) => {
    const record = await requireRepository(repository).getInference(validateId(request.params.id), request.user.id);
    if (!record) throw new ResourceNotFoundError();
    response.json(record);
  });

  router.get('/experiments/:id', requireUser, async (request, response) => {
    const record = await requireRepository(repository).getExperiment(validateId(request.params.id), request.user.id);
    if (!record) throw new ResourceNotFoundError();
    response.json(record);
  });

  router.get('/benchmarks/:id', requireUser, async (request, response) => {
    const record = await requireRepository(repository).getBenchmark(validateId(request.params.id), request.user.id);
    if (!record) throw new ResourceNotFoundError();
    response.json(record);
  });

  for (const [path, kind] of [
    ['simulations', 'simulation'], ['inference', 'inference'], ['experiments', 'experiment'], ['benchmarks', 'benchmark'],
  ]) {
    router.delete(`/${path}/:id`, requireUser, async (request, response) => {
      const deleted = await requireRepository(repository).deleteAnalysis(kind, validateId(request.params.id), request.user.id);
      if (!deleted) throw new ResourceNotFoundError();
      response.status(204).end();
    });
  }

  router.use((_request, _response, next) => {
    next(new ApiError(404, 'NOT_FOUND', 'Route not found'));
  });

  return router;
}
