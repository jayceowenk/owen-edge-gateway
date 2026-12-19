import type { Context } from 'hono';
import OpenAI from '../providers/openai/api';
import Anthropic from '../providers/anthropic/api';
import { GoogleApiConfig } from '../providers/google/api';
import Xai from '../providers/x-ai/api';
import DeepSeek from '../providers/deepseek/api';
import Moonshot from '../providers/moonshot/api';
import { messages } from './claude';
import { type Family, PolicyError } from './registry';
import type { Model } from '../charter/pricing';
import type { Chat } from '../charter/validation';

const providers = {
  openai: OpenAI,
  anthropic: Anthropic,
  google: GoogleApiConfig,
  xai: Xai,
  deepseek: DeepSeek,
  moonshot: Moonshot,
};
export type Env = Partial<Record<`${Uppercase<Family>}_API_KEY`, string>> & {
  ENVIRONMENT?: string;
  CHARTER_ADMIN_TOKEN?: string;
  OWEN_GATEWAY_TOKEN?: string;
  BUDGET_STATUS?: string;
  ALLOW_DEV_PROVIDER?: string;
  DEV_CHAT_URL?: string;
  VERTEX_PROJECT?: string;
  VERTEX_ACCESS_TOKEN?: string;
  TENANT_BUDGET?: DurableObjectNamespace;
  LEDGER?: D1Database;
};
export type Transport = (url: string, init: RequestInit) => Promise<Response>;
export function credential(env: Env, m: Model, alias?: string) {
  return alias === 'vertex-ai' && m.family === 'google'
    ? env.VERTEX_ACCESS_TOKEN
    : env[
        (m.family.toUpperCase() + '_API_KEY') as `${Uppercase<Family>}_API_KEY`
      ];
}

export async function request(
  c: Context,
  env: Env,
  m: Model,
  data: Chat,
  limit: number,
  alias?: string,
  development = false
) {
  const family = m.family as Family;
  const api = providers[family];
  const key = credential(env, m, alias);
  if (!development && !key)
    throw new PolicyError(503, 'PROVIDER_NOT_CONFIGURED', { family });
  const args = {
    c,
    fn: 'chatComplete' as const,
    providerOptions: { provider: family, apiKey: key },
    gatewayRequestURL: c.req.url,
  };
  const base = await api.getBaseURL(args);
  let url =
    base +
    api.getEndpoint({ ...args, gatewayRequestBodyJSON: { model: m.id } });
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    Authorization: 'Bearer ' + key,
  };
  let model = m.id;
  const native = family === 'anthropic' && !development;
  if (development) {
    if (
      !env.DEV_CHAT_URL ||
      !/^http:\/\/(localhost|127\.0\.0\.1):\d+\//.test(env.DEV_CHAT_URL)
    )
      throw new PolicyError(503, 'LOCAL_ENDPOINT_REQUIRED');
    url = env.DEV_CHAT_URL;
    delete headers.Authorization;
  } else if (native) {
    delete headers.Authorization;
    headers['x-api-key'] = key!;
    headers['anthropic-version'] = '2023-06-01';
  } else if (family === 'google') {
    url = base + '/v1beta/openai/chat/completions';
    if (alias === 'vertex-ai') {
      if (!env.VERTEX_PROJECT || !/^[-a-z0-9]+$/.test(env.VERTEX_PROJECT))
        throw new PolicyError(503, 'VERTEX_PROJECT_REQUIRED');
      url =
        'https://aiplatform.googleapis.com/v1/projects/' +
        env.VERTEX_PROJECT +
        '/locations/global/endpoints/openapi/chat/completions';
      model = 'google/' + model;
    }
  } else if (family === 'moonshot')
    url =
      'https://api.moonshot.ai' +
      api.getEndpoint({ ...args, gatewayRequestBodyJSON: { model } });
  const body = native
    ? messages(data, model, limit)
    : {
        ...data,
        model,
        max_tokens: family === 'openai' ? undefined : limit,
        max_completion_tokens: family === 'openai' ? limit : undefined,
        stream_options: data.stream
          ? { ...data.stream_options, include_usage: true }
          : undefined,
      };
  return {
    url,
    native,
    init: {
      method: 'POST',
      headers,
      redirect: 'manual' as const,
      body: JSON.stringify(body),
    },
  };
}
