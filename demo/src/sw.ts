import { startServiceWorker } from 'keel/updates/sw';
import { POLICY_KEY } from './policy-key';

startServiceWorker({ policyKey: POLICY_KEY });
