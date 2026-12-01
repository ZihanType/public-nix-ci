import { WorkerEntrypoint } from 'cloudflare:workers';
import { authenticatedWorker } from './worker-auth.mjs';
import { routeCache } from './gateway-router.mjs';

class Gateway extends WorkerEntrypoint {
  fetch(request) { return routeCache(request, this.env); }
}

// 统一入口只持有客户端口令，GHCR 令牌保留在内部读取服务。
export default authenticatedWorker(Gateway, { requireRegistryToken: false });
