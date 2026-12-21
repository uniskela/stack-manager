import { normalizeWudSnapshot } from '@/server/providers/wud/client';

function container(
  watcher: string,
  labels: Record<string, unknown>,
  updateAvailable: boolean,
  digestOnly = false,
) {
  return {
    watcher,
    labels,
    updateAvailable,
    updateKind: { kind: digestOnly ? 'digest' : 'tag' },
    checkedAt: '2026-11-01T10:00:00Z',
    image: { registry: { url: 'https://index.docker.io' }, name: 'library/nginx', tag: { value: '1.26' } },
    result: { tag: digestOnly ? '1.26' : '1.28' },
  };
}

export function multiHostWudSnapshot() {
  const compose = (project: string, path?: string) => ({
    'com.docker.compose.project': project,
    'com.docker.compose.service': 'web_app',
    ...(path ? { 'com.docker.compose.project.config_files': path } : {}),
  });
  const swarm = {
    'com.docker.stack.namespace': 'metrics_stack',
    'com.docker.swarm.service.name': 'metrics_stack_web_app',
    'com.docker.swarm.service.id': 'synthetic-service-id',
  };
  return normalizeWudSnapshot([
    container('host-a', compose('web', '/synthetic/checkout/web/compose.yaml'), true),
    container('host-b', compose('web'), true),
    container('host-a', swarm, true),
    container('host-c', swarm, true, true),
    container('host-a', { ...compose('wrong'), ...swarm }, true),
    container('host-b', { 'com.docker.swarm.service.name': 'incomplete_web_app' }, true),
    ...Array.from({ length: 32 }, (_, i) => container('host-d', {}, i < 8, i < 4)),
    ...Array.from({ length: 68 }, (_, i) => container('host-d', compose(`fixture-${i}`), i < 25)),
  ]);
}
