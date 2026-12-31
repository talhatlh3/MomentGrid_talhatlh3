import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { readCookie } from '../utils/cookies.js';
import { Router } from 'express';
import { requireAuth } from '../middleware/require-auth.js';
import { getAIProviderDirectory, accessLabels, checkedOn } from '../services/ai-directory.js';
import { getAIConfiguration, updateAIConfiguration, resolveAIEnvironment } from '../services/ai-configuration.js';
import { aiProviders, aiTasks, createAIService } from '../services/ai.js';
import prisma from '../config/prisma.js';
import { taskChain } from '../services/ai-task-routing.js';
import { sameAIChain } from '../services/ai-chain-match.js';
import { getAIUsage, getRoutingPolicy, saveRoutingPolicy, runTextTask, validateChain, summarizeModelHealth } from '../services/ai-routing.js';
import { searchVideos } from '../services/research.js';
import { discoveryDiagnostics, discoveryHistory, saveDiscoverySnapshots, purgeDiscovery, updateDiscoverySettings } from '../services/discovery.js';
import { runAssistantTurn } from '../services/ai-chat.js';
import { getMediaQueue } from '../queues/media.queue.js';
import { getMediaWorkerHealth } from '../services/assistant-monitor.js';
import { retryStudioJob } from '../services/studio-jobs.js';

export function createAIRouter(env = process.env, service, db) {
  const router = Router();
  service ||= createAIService(env, fetch, db);
  const store = db || prisma;
  let searching = false;
  let lastSearch = 0;
  let testing = false;
  let lastTest = 0;
  router.use(requireAuth, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  function csrfToken(req) {
    return createHmac('sha256', process.env.JWT_SECRET)
      .update('ai-test:' + readCookie(req, 'mg_session')).digest('hex');
  }
  function validCsrf(req) {
    const received = Buffer.from(req.get('X-MomentGrid-AI') || '');
    const expected = Buffer.from(csrfToken(req));
    const hasBody = req.get('transfer-encoding') !== undefined ||
      Number(req.get('content-length') || 0) > 0;
    const validContentType = (!hasBody && req.method === 'DELETE') || req.is('application/json');
    return validContentType && received.length === expected.length && timingSafeEqual(received, expected);
  }
  function safeError(res, error) {
    return res.status(error.status || 503).json({ error: error.status ? error.message : 'AI configuration unavailable.' });
  }
  router.get('/providers', async (req, res) => {
    try {
      const providers = aiProviders(await resolveAIEnvironment(env, db));
      res.json({ providers, directory: getAIProviderDirectory(providers), accessLabels, checkedOn, tasks: aiTasks, csrfToken: csrfToken(req) });
    } catch (error) { safeError(res, error); }
  });
  router.get('/configuration', async (req, res) => {
    try { res.json({ ...await getAIConfiguration(env, db), csrfToken: csrfToken(req) }); }
    catch (error) { safeError(res, error); }
  });
  router.post('/configuration/:provider', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid AI configuration request.' });
    try { res.json({ ...await updateAIConfiguration(req.params.provider, req.body, env, db), csrfToken: csrfToken(req) }); }
    catch (error) { safeError(res, error); }
  });
  router.get('/models', async (req, res) => {
    try {
      res.json({ models: await service.listModels(req.query.provider, req.query.kind || 'text') });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.status ? error.message : 'Model catalog unavailable.' });
    }
  });
  router.get('/usage', async (req, res) => {
    try {
      const usage = await getAIUsage(store, req.query.modelDiagnostics === '1');
      if (req.query.refreshProviders === '1' && typeof service.getQuotaSnapshot === 'function') {
        try {
          const snapshot = await service.getQuotaSnapshot('openrouter');
          usage.liveQuotaSnapshots = snapshot ? [snapshot] : [];
        } catch (error) {
          // Usage history must remain available when an optional provider is offline.
          usage.quotaRefreshWarnings = ['OpenRouter live quota could not be refreshed. Check its free-only connection.'];
        }
      }
      res.json(usage);
    } catch { res.status(503).json({ error: 'Usage tracking unavailable. Apply the AI routing database migration and check PostgreSQL.' }); }
  });
  function validateChatModel(provider, model) {
    // Validate provider/model shape here. The existing AI adapter performs the authoritative
    // live free-only model-catalogue check immediately before every inference.
    validateChain([{ provider, model }]);
  }

  router.get('/conversations', async (req, res) => {
    try {
      const owner = req.user.email.toLowerCase();
      const conversations = await store.aiChatThread.findMany({
        where: { owner },
        orderBy: { updatedAt: 'desc' },
        take: 30,
        select: { id: true, title: true, provider: true, model: true, consentedProvider: true, createdAt: true, updatedAt: true }
      });
      res.json({ conversations });
    } catch { res.status(503).json({ error: 'Assistant conversations are unavailable. Check the AI chat database migration.' }); }
  });

  router.post('/conversations', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid AI assistant request.' });
    const { provider, model, consent } = req.body || {};
    if (consent !== true) return res.status(400).json({ error: 'Confirm that your messages and relevant MomentGrid read-only data may be sent to the selected AI provider.' });
    try {
      await validateChatModel(provider, model);
      const owner = req.user.email.toLowerCase();
      if (await store.aiChatThread.count({ where: { owner } }) >= 50) return res.status(409).json({ error: 'Conversation limit reached. Delete an older conversation first.' });
      const thread = await store.aiChatThread.create({
        data: { id: randomUUID(), owner, title: 'New conversation', provider, model, consentedAt: new Date(), consentedProvider: provider },
        select: { id: true, title: true, provider: true, model: true, createdAt: true, updatedAt: true, consentedAt: true, consentedProvider: true }
      });
      res.status(201).json({ conversation: thread });
    } catch (error) { safeError(res, error); }
  });

  router.get('/conversations/:id', async (req, res) => {
    try {
      const conversation = await store.aiChatThread.findFirst({
        where: { id: req.params.id, owner: req.user.email.toLowerCase() },
        select: {
          id: true, title: true, provider: true, model: true, consentedAt: true,
          consentedProvider: true, createdAt: true, updatedAt: true,
          messages: {
            orderBy: { createdAt: 'asc' }, take: 100,
            select: { id: true, role: true, content: true, tools: true, action: true, createdAt: true }
          }
        }
      });
      if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
      const actionIds = conversation.messages.map(item => item.action?.id).filter(Boolean);
      if (actionIds.length) {
        const approvals = await store.aiActionApproval.findMany({
          where: { id: { in: actionIds }, owner: req.user.email.toLowerCase() },
          select: { id: true, status: true, expiresAt: true, resultJobId: true }
        });
        const byId = new Map(approvals.map(item => [item.id, item]));
        conversation.messages = conversation.messages.map(item => {
          if (!item.action || !byId.has(item.action.id)) return item;
          const approval = byId.get(item.action.id);
          const status = approval.status === 'pending' && approval.expiresAt <= new Date() ? 'expired' : approval.status;
          return { ...item, action: { ...item.action, ...approval, status } };
        });
      }
      res.json({ conversation });
    } catch { res.status(503).json({ error: 'Conversation could not be loaded.' }); }
  });

  router.post('/conversations/:id/messages', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid AI assistant request.' });
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message || message.length > 5000) return res.status(400).json({ error: 'Enter a message of 1 to 5,000 characters.' });
    try {
      const owner = req.user.email.toLowerCase();
      const thread = await store.aiChatThread.findFirst({ where: { id: req.params.id, owner } });
      if (!thread) return res.status(404).json({ error: 'Conversation not found.' });
      if (!thread.consentedAt) return res.status(409).json({ error: 'Create a new conversation and confirm AI data sharing first.' });
      const provider = req.body?.provider || thread.provider;
      const model = req.body?.model || thread.model;
      await validateChatModel(provider, model);
      if (thread.consentedProvider !== provider) {
        if (req.body?.consent !== true) {
          return res.status(400).json({ error: 'You selected a different provider. Confirm that your messages and relevant MomentGrid data may be shared with this provider.' });
        }
        await store.aiChatThread.update({
          where: { id: thread.id },
          data: { consentedAt: new Date(), consentedProvider: provider }
        });
      }
      const selected = await store.aiChatThread.update({
        where: { id: thread.id }, data: { provider, model }
      });
      const result = await runAssistantTurn({ thread: selected, owner, message, db: store, ai: service });
      res.json({ thread: result.thread, message: result.message });
    } catch (error) { safeError(res, error); }
  });

  router.delete('/conversations/:id', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid AI assistant request.' });
    try {
      const owner = req.user.email.toLowerCase();
      const result = await store.aiChatThread.deleteMany({ where: { id: req.params.id, owner } });
      if (!result.count) return res.status(404).json({ error: 'Conversation not found.' });
      res.json({ ok: true });
    } catch { res.status(503).json({ error: 'Conversation could not be deleted.' }); }
  });

  router.get('/notifications', async (req, res) => {
    try {
      const owner = req.user.email.toLowerCase();
      const [notifications, unreadCount, projects, worker] = await Promise.all([
        store.assistantNotification.findMany({
          where: { owner },
          orderBy: { createdAt: 'desc' },
          take: 30,
          select: { id: true, type: true, severity: true, title: true, message: true, resourceId: true, readAt: true, createdAt: true }
        }),
        store.assistantNotification.count({ where: { owner, readAt: null } }),
        store.studioProject.findMany({ where: { owner }, select: { id: true } }),
        getMediaWorkerHealth()
      ]);
      const projectIds = projects.map(project => project.id);
      const jobs = projectIds.length ? await store.studioJob.findMany({
        where: { projectId: { in: projectIds } },
        orderBy: { createdAt: 'desc' },
        take: 500,
        select: { state: true, createdAt: true }
      }) : [];
      const finished = jobs.filter(job => ['completed', 'failed'].includes(job.state));
      res.json({
        notifications,
        unreadCount,
        csrfToken: csrfToken(req),
        worker,
        metrics: {
          projects: projects.length,
          processing: jobs.filter(job => ['waiting', 'active', 'pausing', 'cancelling'].includes(job.state)).length,
          failed: jobs.filter(job => job.state === 'failed').length,
          completed: jobs.filter(job => job.state === 'completed').length,
          completionRate: finished.length ? Math.round(finished.filter(job => job.state === 'completed').length / finished.length * 100) : null,
          sampledJobs: jobs.length
        }
      });
    } catch {
      res.status(503).json({ error: 'Dashboard monitoring is unavailable. Check the database and Redis connection.' });
    }
  });

  router.post('/notifications/read-all', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid notification request.' });
    try {
      await store.assistantNotification.updateMany({
        where: { owner: req.user.email.toLowerCase(), readAt: null },
        data: { readAt: new Date() }
      });
      res.json({ ok: true });
    } catch { res.status(503).json({ error: 'Notifications could not be updated.' }); }
  });

  router.post('/notifications/:id/read', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid notification request.' });
    try {
      const result = await store.assistantNotification.updateMany({
        where: { id: req.params.id, owner: req.user.email.toLowerCase() },
        data: { readAt: new Date() }
      });
      if (!result.count) return res.status(404).json({ error: 'Notification not found.' });
      res.json({ ok: true });
    } catch { res.status(503).json({ error: 'Notification could not be updated.' }); }
  });

  router.post('/actions/:id/confirm', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid AI action request.' });
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Explicit confirmation is required.' });
    const owner = req.user.email.toLowerCase();
    try {
      const approval = await store.aiActionApproval.findFirst({
        where: { id: req.params.id, owner, kind: 'retry-studio-job' }
      });
      if (!approval) return res.status(404).json({ error: 'Action approval not found.' });
      const thread = await store.aiChatThread.findFirst({
        where: { id: approval.threadId, owner },
        select: { id: true }
      });
      if (!thread) return res.status(409).json({ error: 'The assistant conversation for this approval no longer exists.' });
      const now = new Date();
      if (approval.status !== 'pending' || approval.expiresAt <= now) {
        return res.status(409).json({ error: 'This approval has expired or has already been used. Ask the assistant to prepare a new one.' });
      }
      const claimed = await store.aiActionApproval.updateMany({
        where: { id: approval.id, owner, status: 'pending', expiresAt: { gt: now } },
        data: { status: 'confirming', confirmedAt: now }
      });
      if (!claimed.count) return res.status(409).json({ error: 'This approval is no longer available.' });
      try {
        const result = await retryStudioJob({
          owner, projectId: approval.projectId, jobId: approval.jobId,
          db: store, queue: getMediaQueue()
        });
        await store.aiActionApproval.update({
          where: { id: approval.id },
          data: { status: 'completed', resultJobId: result.id }
        });
        res.json({ ok: true, jobId: result.id, projectId: result.projectId, kind: result.kind });
      } catch (error) {
        await store.aiActionApproval.update({
          where: { id: approval.id },
          data: { status: 'failed' }
        });
        safeError(res, error);
      }
    } catch (error) { safeError(res, error); }
  });

  router.post('/actions/:id/cancel', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid AI action request.' });
    try {
      const result = await store.aiActionApproval.updateMany({
        where: { id: req.params.id, owner: req.user.email.toLowerCase(), status: 'pending' },
        data: { status: 'cancelled' }
      });
      if (!result.count) return res.status(404).json({ error: 'Pending action approval not found.' });
      res.json({ ok: true });
    } catch { res.status(503).json({ error: 'Action approval could not be cancelled.' }); }
  });

  router.post('/routing', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid AI routing request.' });
    try { res.json(await saveRoutingPolicy(req.body, store)); }
    catch (error) { safeError(res, error); }
  });
  router.get('/research/providers', async (req, res) => {
    try { res.json(await discoveryDiagnostics(store, env)); }
    catch { res.status(503).json({ error: 'Discovery diagnostics unavailable. Check the database migration.' }); }
  });
  router.post('/research/providers/settings', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid discovery settings request.' });
    try { res.json(await updateDiscoverySettings(store, req.body, env)); }
    catch (error) { safeError(res, error); }
  });
  router.post('/research/manual', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid manual research request.' });
    const { url, views, likes, comments, publishedAt, title = '', author = '' } = req.body || {};
    let parsed;
    try { parsed = new URL(String(url || '')); } catch { return res.status(400).json({ error: 'Enter a valid public Instagram or TikTok URL.' }); }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!['instagram.com', 'tiktok.com'].some(value => host === value || host.endsWith('.' + value))) return res.status(400).json({ error: 'Only Instagram and TikTok URLs are supported.' });
    const count = value => value === '' || value == null ? null : (/^\d{1,19}$/.test(String(value)) ? String(value) : false);
    const checkedViews = count(views);
    if (checkedViews === false) return res.status(400).json({ error: 'Views must be a whole number.' });
    if (publishedAt && (!Number.isFinite(Date.parse(publishedAt)) || Date.parse(publishedAt) > Date.now())) return res.status(400).json({ error: 'Enter a valid past publication date.' });
    res.status(201).json({ video: { id: url, url, platform: host === 'tiktok.com' || host.endsWith('.tiktok.com') ? 'tiktok' : 'instagram', title: String(title).slice(0, 200), author: String(author).slice(0, 100), views: checkedViews, likes: count(likes) || null, comments: count(comments) || null, publishedAt: publishedAt || null, checkedAt: new Date().toISOString(), verification: 'manual-browser', provider: 'Manual browser verification' } });
  });
  router.get('/research/history/:videoId', async (req, res) => {
    try { res.json({ snapshots: await discoveryHistory(store, req.user.email.toLowerCase(), req.params.videoId) }); }
    catch (error) { safeError(res, error); }
  });
  router.post('/research/search', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid research request.' });
    if (searching || Date.now() - lastSearch < 3000) return res.status(429).json({ error: 'Wait before searching again.' });
    searching = true; lastSearch = Date.now();
    try {
      const result = await searchVideos(req.body, store);
      await purgeDiscovery(store);
      await saveDiscoverySnapshots(store, req.user.email.toLowerCase(), result.videos || []);
      res.json(result);
    }
    catch (error) {
      res.status(error.status || 502).json({ error: [400, 409, 429].includes(error.status) ? error.message : 'YouTube search unavailable. Check the connection and API quota.' });
    } finally { searching = false; }
  });
  router.post('/research/runs', async (req, res) => {
    if (!validCsrf(req)) return res.status(403).json({ error: 'Invalid research request.' });
    const { topic, notes = '', chain, consent, mode = 'strategy' } = req.body || {};
    if (!['strategy','facts','optimization','planner'].includes(mode) || consent !== true || typeof topic !== 'string' || !topic.trim() || topic.length > 150 ||
      typeof notes !== 'string' || notes.length > 2500) return res.status(400).json({ error: 'Enter a topic and confirm sharing your notes with the approved chain.' });
    try {
      const entries = validateChain(chain);
      const policy = await getRoutingPolicy(store);
      if (!entries.length || !sameAIChain(entries, taskChain(policy, 'research'))) return res.status(409).json({ error: 'Refresh the saved fallback chain and review the approved models.' });
      const owner = req.user.email.toLowerCase();
      const active = await store.researchRun.findFirst({ where: { owner, status: { in: ['queued', 'running'] } } });
      if (active) return res.status(409).json({ error: 'A research analysis is already queued or running. Check its status.' });
      const id = randomUUID();
      await store.researchRun.create({ data: { id, owner, topic: topic.trim(), status: 'queued' } });
      try {
        await getMediaQueue().add('research-analysis', { id, topic: topic.trim(), notes, chain: entries, mode }, { jobId: 'research-' + id, attempts: 1, removeOnComplete: true, removeOnFail: true });
      } catch {
        await store.researchRun.updateMany({ where: { id }, data: { status: 'failed', error: 'Research queue unavailable.' } });
        return res.status(503).json({ error: 'Research queue unavailable. Check Redis and the media worker.' });
      }
      res.status(202).json({ id });
    } catch (error) { safeError(res, error); }
  });
  router.get('/research/runs', async (req, res) => {
    try {
      const runs = await store.researchRun.findMany({ where: { owner: req.user.email.toLowerCase() }, orderBy: { createdAt: 'desc' }, take: 15 });
      for (const run of runs) {
        if (!['queued', 'running'].includes(run.status) || Date.now() - new Date(run.updatedAt).getTime() < 120000) continue;
        try {
          const job = await getMediaQueue().getJob('research-' + run.id);
          if (!job || ['failed', 'completed'].includes(await job.getState())) {
            const data = { status: 'failed', error: 'Research worker stopped or job is missing. Try again.' };
            const changed = await store.researchRun.updateMany({ where: { id: run.id, status: run.status }, data });
            if (changed.count) Object.assign(run, data);
          }
        } catch { /* Preserve durable state if Redis is offline. */ }
      }
      res.json({ runs });
    } catch (error) { safeError(res, error); }
  });
  router.get('/research/runs/:id', async (req, res) => {
    try {
      const run = await store.researchRun.findFirst({ where: { id: req.params.id, owner: req.user.email.toLowerCase() } });
      if (!run) return res.status(404).json({ error: 'Research run not found.' });
      const attempts = await store.aiUsageEvent.findMany({ where: { runId: run.id }, orderBy: { createdAt: 'asc' } });
      res.json({ ...run, attempts });
    } catch (error) { safeError(res, error); }
  });
  router.post('/test', async (req, res) => {
    // Session-bound proof works even when the Codespaces proxy rewrites Origin.
    if (!validCsrf(req)) {
      return res.status(403).json({ error: 'Invalid AI test request.' });
    }
    const { provider, model, assistant = false } = req.body || {};
    if (provider === 'openai') {
      return res.status(409).json({ error: 'Direct OpenAI API is disabled in MomentGrid free-only mode.' });
    }
    try { validateChain([{ provider, model }]); }
    catch (error) { return safeError(res, error); }
    if (assistant && (provider === 'nvidia' || (provider === 'freellmapi' && model.startsWith('nvidia:')))) {
      return res.status(409).json({ error: 'Unverified NVIDIA developer candidates are excluded from Assistant tests.' });
    }
    const tracked = (db?.aiUsageEvent || env.DATABASE_URL) && service.generateTextDetailed;
    if (assistant && !tracked) return res.status(503).json({ error: 'Persistent diagnostic tracking is unavailable.' });
    if (testing || Date.now() - lastTest < 10000) {
      return res.status(429).json({ error: 'Wait 10 seconds between model tests.' });
    }
    testing = true;
    lastTest = Date.now();
    let diagnostic = null;
    try {
      // Diagnostics test only the selected model, not the fallback chain.
      const prompt = 'Reply with exactly one word: READY';
      let output;
      if (tracked) {
        const result = await runTextTask({ chain: [{ provider, model }], task: 'diagnostic', prompt, maxTokens: 256, ai: service, db: store,
          onAttempt: async history => {
            const attempt = history.at(-1);
            if (attempt.status !== 'running') {
              diagnostic = summarizeModelHealth([{ ...attempt, task: 'diagnostic', createdAt: attempt.checkedAt }])[0] || null;
            }
          }
        });
        output = result.output;
      } else output = await service.generateText(provider, model, prompt);
      res.json({ provider, model, output: output.slice(0, 500), checkedAt: diagnostic?.checkedAt || new Date().toISOString(), diagnostic });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.status ? error.message : 'AI test failed.', diagnostic });
    } finally {
      testing = false;
    }
  });
  return router;
}
