import Upstream from './build/worker/shim.mjs';
import { authenticatedWorker } from './worker-auth.mjs';
import { nativeNarWorker } from './worker-cache.mjs';

export default authenticatedWorker(nativeNarWorker(Upstream));
