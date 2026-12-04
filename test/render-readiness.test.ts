import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { readDocument } from '../src/store';
import type { Env } from '../src/types';

afterEach(() => vi.unstubAllGlobals());
it('checks the origin, renderer and cache for required content, without saving a loading shell', async () => {
  const source = 'https://readiness.example.org/observations';
  const shell = '# Observations\n\n' + 'Select a station to see the recorded temperature, time of observation and quality checks. '.repeat(3) + '\n\nLoading public observations...';
  const body = shell.replace('Loading public observations...', 'Station ALPHA reported 23.5 degrees Celsius.');
  const fakeEnv = {...env, BROWSER:undefined, CF_API_TOKEN:'fixture', CF_ACCOUNT_ID:'fixture'} as Env;
  let rendered = body;
  vi.stubGlobal('fetch', vi.fn(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /');
    if (url === source) return new Response(shell, {headers:{'Content-Type':'text/markdown'}});
    if (url.includes('/browser-rendering/markdown') || url.includes('/browser-run/markdown')) {
      expect(JSON.stringify(init?.body)).not.toContain('expected_text');
      return Response.json({success:true,result:rendered});
    }
    return new Response(shell);
  }));
  async function run(phrase?: string) {
    const url = new URL('https://agentsweb.org/fetch'); url.searchParams.set('url',source);
    if (phrase) url.searchParams.set('expected_text',phrase);
    const ctx=createExecutionContext(); const r=await worker.fetch(new Request(url),fakeEnv,ctx); await waitOnExecutionContext(ctx); return r;
  }
  const initial=await run(); expect(initial.status).toBe(200);
  expect((await initial.json<{markdown:string}>()).markdown).toContain('Station ALPHA');
  rendered=body.replace('ALPHA','BRAVO');
  const next=await run('station   bravo'); expect(next.status).toBe(200);
  expect((await next.json<{markdown:string}>()).markdown).toContain('Station BRAVO');
  expect((await run('station NEVER')).status).toBe(502);
  expect((await readDocument(fakeEnv,source))?.markdown).toContain('Station BRAVO');
});
