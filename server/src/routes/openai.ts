import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { VirtualApi } from '@deeproute/shared';
import type { RouterDatabase } from '../db/database.js';
import type { ProxyExecutor } from '../engine/proxy.js';

function extractBearerToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim()) {
    return xKey.trim();
  }
  return null;
}

function resolveVirtualApi(
  store: RouterDatabase,
  req: FastifyRequest,
  slug?: string
): { vapi?: VirtualApi; errorStatus?: number; errorMessage?: string } {
  const token = extractBearerToken(req);

  if (slug) {
    const vapi = store.getVirtualApiBySlug(slug);
    if (!vapi) {
      return { errorStatus: 404, errorMessage: `Virtual API route "${slug}" not found.` };
    }
    if (!vapi.enabled) {
      return { errorStatus: 503, errorMessage: `Virtual API route "${slug}" is disabled.` };
    }
    if (vapi.requireAuth && token !== vapi.apiKey) {
      return { errorStatus: 401, errorMessage: `Invalid or missing Bearer API key for route "${slug}".` };
    }
    return { vapi };
  }

  if (token) {
    const vapi = store.getVirtualApiByKey(token);
    if (!vapi) {
      return { errorStatus: 401, errorMessage: 'Invalid DeepRoute Virtual API key.' };
    }
    if (!vapi.enabled) {
      return { errorStatus: 503, errorMessage: `Virtual API "${vapi.name}" is disabled.` };
    }
    return { vapi };
  }

  // Fallback: if there is an enabled virtual API with requireAuth=false, allow keyless local usage
  const openRoute = store.listVirtualApis().find((v) => v.enabled && !v.requireAuth);
  if (openRoute) {
    return { vapi: openRoute };
  }

  return {
    errorStatus: 401,
    errorMessage:
      'Missing API key. Pass Authorization: Bearer <virtual-api-key> or call a keyless /r/:slug/v1 endpoint.',
  };
}

function buildModelsList(store: RouterDatabase, vapi?: VirtualApi | null) {
  const allProviders = store.listProviders().filter((p) => p.enabled);
  let providers = allProviders;
  const extraModels = new Set<string>();

  if (vapi) {
    const accounts = store.listAccounts().filter((a) => a.enabled);
    const accountMap = new Map(accounts.map((a) => [a.id, a]));
    const providerMap = new Map(allProviders.map((p) => [p.id, p]));
    const scopedProviderIds = new Set<string>();

    const attachedGroups = (vapi.groupIds ?? [])
      .map((id) => store.getSubscriptionGroup(id))
      .filter((g): g is NonNullable<typeof g> => Boolean(g && g.enabled));

    for (const g of attachedGroups) {
      for (const accId of g.accountIds) {
        const acc = accountMap.get(accId);
        if (!acc || !providerMap.has(acc.providerId)) continue;
        scopedProviderIds.add(acc.providerId);
        if (acc.modelOverride) extraModels.add(acc.modelOverride);
      }
    }

    for (const t of vapi.targets) {
      const acc = accountMap.get(t.accountId);
      if (!acc || !providerMap.has(acc.providerId)) continue;
      scopedProviderIds.add(acc.providerId);
      if (t.modelOverride) extraModels.add(t.modelOverride);
      if (acc.modelOverride) extraModels.add(acc.modelOverride);
    }

    if (scopedProviderIds.size > 0) {
      providers = allProviders.filter((p) => scopedProviderIds.has(p.id));
    } else if (attachedGroups.length === 0 && vapi.targets.length === 0) {
      const cloud = allProviders.filter((p) => !p.isLocal);
      providers = cloud.length > 0 ? cloud : allProviders;
    } else {
      providers = [];
    }
  }

  const modelIds = new Set<string>(extraModels);
  for (const p of providers) {
    for (const m of p.discoveredModels) modelIds.add(m);
    for (const k of Object.keys(p.modelMap)) modelIds.add(k);
    if (p.defaultModel) modelIds.add(p.defaultModel);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    object: 'list',
    data: Array.from(modelIds).map((id) => ({
      id,
      object: 'model',
      created: nowSec,
      owned_by: 'deeproute',
    })),
  };
}

export function registerOpenAIRoutes(
  app: FastifyInstance,
  deps: { store: RouterDatabase; proxy: ProxyExecutor }
): void {
  const { store, proxy } = deps;

  const handle = async (
    req: FastifyRequest,
    reply: FastifyReply,
    endpointPath: '/chat/completions' | '/completions' | '/embeddings' | '/messages' | '/responses',
    slug?: string
  ) => {
    const resolved = resolveVirtualApi(store, req, slug);
    if (!resolved.vapi) {
      return reply.status(resolved.errorStatus ?? 401).send({
        error: {
          message: resolved.errorMessage,
          type: 'authentication_error',
        },
      });
    }
    await proxy.handleProxyRequest(req, reply, resolved.vapi, endpointPath);
  };

  // Standard OpenAI, Anthropic (/v1/messages), and Codex Responses (/v1/responses) paths
  // Virtual API selection is controlled by the caller's API key (Authorization: Bearer or x-api-key).
  app.get('/v1/models', async (req, reply) => {
    const token = extractBearerToken(req);
    if (token) {
      const resolved = resolveVirtualApi(store, req);
      if (!resolved.vapi) {
        return reply.status(resolved.errorStatus ?? 401).send({
          error: { message: resolved.errorMessage, type: 'authentication_error' },
        });
      }
      return buildModelsList(store, resolved.vapi);
    }
    const openRoute = store.listVirtualApis().find((v) => v.enabled && !v.requireAuth);
    return buildModelsList(store, openRoute ?? null);
  });
  app.post('/v1/chat/completions', async (req, reply) => handle(req, reply, '/chat/completions'));
  app.post('/v1/completions', async (req, reply) => handle(req, reply, '/completions'));
  app.post('/v1/embeddings', async (req, reply) => handle(req, reply, '/embeddings'));
  app.post('/v1/messages', async (req, reply) => handle(req, reply, '/messages'));
  app.post('/v1/responses', async (req, reply) => handle(req, reply, '/responses'));

  // Legacy named Virtual API slug paths (/r/:slug/v1/*) kept for backwards compatibility
  app.get('/r/:slug/v1/models', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const resolved = resolveVirtualApi(store, req, slug);
    if (!resolved.vapi) {
      return reply.status(resolved.errorStatus ?? 401).send({
        error: { message: resolved.errorMessage, type: 'authentication_error' },
      });
    }
    return buildModelsList(store, resolved.vapi);
  });

  app.post('/r/:slug/v1/chat/completions', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    return handle(req, reply, '/chat/completions', slug);
  });

  app.post('/r/:slug/v1/completions', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    return handle(req, reply, '/completions', slug);
  });

  app.post('/r/:slug/v1/embeddings', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    return handle(req, reply, '/embeddings', slug);
  });

  app.post('/r/:slug/v1/messages', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    return handle(req, reply, '/messages', slug);
  });

  app.post('/r/:slug/v1/responses', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    return handle(req, reply, '/responses', slug);
  });
}
