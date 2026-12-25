import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import ts from 'typescript';
const load = createRequire(import.meta.url);
const { Response } = globalThis;
load.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(
  fs.readFileSync(file, 'utf8').replaceAll('from "@shared/', 'from "' + path.join(process.cwd(), 'src/shared').replaceAll('\\', '/') + '/'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } },
).outputText, file);
const { ProjectStore } = load('../../storage/project-store.ts');
const { GenerationJobQueue } = load('../job-queue.ts');
const { ProviderRateLimiter } = load('../provider-rate-limiter.ts');
const [root, projectId, shotId, stage] = process.argv.slice(2);
const isVideo = stage === 'accepted';
const view = isVideo
  ? { id: 'mock', name: 'mock', protocol: 'kling-video', baseUrl: 'https://api-beijing.klingai.com', enabled: true, hasSecret: true, models: ['kling-v2-master'] }
  : { id: 'mock', name: 'mock', protocol: 'openai-image', baseUrl: 'https://mock.invalid/v1', enabled: true, hasSecret: true, models: ['gpt-image-1'] };
const modelId = view.models[0];
const config = {
  getSnapshot: () => ({ providers: [view], oauthAccounts: [], routing: { [isVideo ? 'video' : 'image']: { source: 'provider', sourceId: 'mock', modelId } } }),
  getProviderCredentials: () => ({ apiKey: 'fake', secondaryKey: 'fake-secondary', view }),
};
const never = () => new Promise(() => {});
const fetcher = async (_url, req) => {
  const method = req?.method || 'GET';
  if (method === 'POST') {
    process.send({ event: 'post' });
    if (stage === 'sent') { process.send({ event: 'point' }); return never(); }
    if (stage === 'accepted') return Response.json({ code: 0, data: { task_id: 'remote_fixture_123' } });
    return Response.json({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] });
  }
  if (stage === 'accepted') { process.send({ event: 'point' }); return never(); }
  throw new Error('unexpected network call');
};
const projects = new ProjectStore(root);
if (stage === 'commit') {
  const original = projects.withProjectDb.bind(projects);
  projects.withProjectDb = (id, fn) => original(id, (db, dir) => fn(new Proxy(db, {
    get(target, key) {
      if (key !== 'run') return target[key];
      return (sql, ...params) => {
        if (/INSERT INTO takes\s*\(/i.test(sql)) {
          const inserted = target.run(sql, ...params);
          process.send({ event: 'point' });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
          return inserted;
        }
        return target.run(sql, ...params);
      };
    },
  }), dir));
}
const limiter = new ProviderRateLimiter();
if (stage === 'queued') await Promise.all(Array.from({ length: 4 }, () => limiter.acquire('openai-image:mock', 4)));
const queue = new GenerationJobQueue(projects, config, {}, fetcher, 1, 5, limiter);
const plan = queue.preparePlan({ projectId, shotId, kind: isVideo ? 'video' : 'image' });
if (!plan.canRun) { process.send({ event: 'error', message: plan.blockingReason }); process.exitCode = 1; }
else {
  const task = queue.confirmAndRun(plan);
  if (stage === 'queued') process.send({ event: 'point' });
  task.catch((error) => { process.send({ event: 'error', message: String(error) }); process.exitCode = 1; });
}
