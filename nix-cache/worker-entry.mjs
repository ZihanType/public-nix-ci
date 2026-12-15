import Upstream from './build/worker/shim.mjs';
import { authenticatedWorker } from './worker-auth.mjs';

export default authenticatedWorker(Upstream);
