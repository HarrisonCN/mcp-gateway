import { describe, expect, it } from 'vitest';
import { EMPTY_EXECUTION_OBSERVATION, executionOutcome, recordExecutionObservation, type ExecutionObservationEvent } from '../src/runtime/execution-observation.js';

describe('protocol-neutral execution observation', () => {
  const cases = [
    { facts: [], state: 'not-dispatched', externalOutcome: 'not-dispatched', applicationObservation: undefined },
    { facts: ['attempted'], state: 'outcome-unknown', externalOutcome: 'unknown', applicationObservation: undefined },
    { facts: ['attempted', 'response-observed'], state: 'upstream-response-observed', externalOutcome: 'unknown', applicationObservation: undefined },
    { facts: ['attempted', 'response-observed', 'application-failure'], state: 'upstream-response-observed', externalOutcome: 'unknown', applicationObservation: 'failure' },
    { facts: ['attempted', 'response-observed', 'application-partial'], state: 'upstream-response-observed', externalOutcome: 'unknown', applicationObservation: 'partial' },
    { facts: ['attempted', 'response-observed', 'protocol-invalid'], state: 'upstream-response-observed', externalOutcome: 'unknown', applicationObservation: 'invalid' },
    // Preserve the adapter contract: a response fact cannot invent a dispatch attempt.
    { facts: ['response-observed'], state: 'not-dispatched', externalOutcome: 'not-dispatched', applicationObservation: undefined },
  ] satisfies Array<{ facts: ExecutionObservationEvent[]; state: string; externalOutcome: string; applicationObservation?: string }>;

  it.each(cases)('keeps transport and application facts distinct: $facts', ({ facts, ...expected }) => {
    expect(executionOutcome(facts.reduce(recordExecutionObservation, EMPTY_EXECUTION_OBSERVATION))).toEqual(expected);
  });

  it('does not mutate or share per-execution facts between calls', () => {
    const attempted = recordExecutionObservation(EMPTY_EXECUTION_OBSERVATION, 'attempted');
    const invalid = recordExecutionObservation(attempted, 'protocol-invalid');
    expect(EMPTY_EXECUTION_OBSERVATION).toEqual({ attempted: false, responseObserved: false });
    expect(attempted).toEqual({ attempted: true, responseObserved: false });
    expect(invalid).toEqual({ attempted: true, responseObserved: false, applicationObservation: 'invalid' });
  });
});
