import { EMPTY_EXECUTION_OBSERVATION, executionOutcome, recordExecutionObservation, type ExecutionObservationEvent } from './execution-observation.js';
import type { ExecutionScheduler } from './execution-scheduler.js';

type Outcome = { success: boolean };
type Observation = ReturnType<typeof executionOutcome>;
interface SettlementInput<T extends Outcome, Intent> {
  scheduler: ExecutionScheduler;
  tenant: string;
  until: number;
  signal: AbortSignal;
  dispatch: (observe: (event: ExecutionObservationEvent) => void) => Promise<T | undefined>;
  evidence?: {
    intent: () => Intent | undefined;
    finish: (intent: Intent, state: Observation['state'], success: boolean, observation: NonNullable<Observation['applicationObservation']> | false) => void;
    persistenceFailed: () => boolean;
    checkpoint?: () => void;
  };
}

/**
 * Internal settlement for a route's guarded workload dispatch; deliberately not an authentication
 * or dispatch-permit API. The adapter may call the upstream only after its existing one-shot
 * authorization and durable boundary checks. No transport headers or identity claims enter here.
 */
export async function settleWorkloadExecution<T extends Outcome, Intent>(input: SettlementInput<T, Intent>) {
  let observation = EMPTY_EXECUTION_OBSERVATION;
  const admission = await input.scheduler.run(input.tenant, input.until, input.signal, () => input.dispatch(event => {
    observation = recordExecutionObservation(observation, event);
  }));
  const outcome = executionOutcome(observation);
  const output = admission.admitted ? admission.value : undefined;
  const evidence = input.evidence;
  let evidenceUnavailable = evidence?.persistenceFailed() ?? false;
  const intent = evidence?.intent();
  if (evidence && intent) {
    try { evidence.finish(intent, outcome.state, output?.success === true, outcome.applicationObservation ?? false); }
    catch { evidenceUnavailable = true; }
    if (!evidenceUnavailable && evidence.checkpoint) {
      // Checkpointing is distinct from durable outcome recording. A signer failure leaves the recorded tail unsigned.
      evidence.checkpoint();
    }
  }
  return { admission, output, outcome, observation, evidenceUnavailable };
}
