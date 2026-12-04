/** Facts from one dispatch adapter invocation, not assertions about external business outcomes. */
export type ExecutionObservationEvent = 'attempted' | 'response-observed' | 'application-failure' | 'application-partial' | 'protocol-invalid';
export type ExecutionApplicationObservation = 'failure' | 'partial' | 'invalid';
export interface ExecutionObservation {
  readonly attempted: boolean;
  readonly responseObserved: boolean;
  readonly applicationObservation?: ExecutionApplicationObservation;
}

export const EMPTY_EXECUTION_OBSERVATION: ExecutionObservation = Object.freeze({ attempted: false, responseObserved: false });

/** Fold adapter facts without executing, authorizing, retrying or interpreting any wire protocol. */
export function recordExecutionObservation(current: ExecutionObservation, event: ExecutionObservationEvent): ExecutionObservation {
  switch (event) {
    case 'attempted': return { ...current, attempted: true };
    case 'response-observed': return { ...current, responseObserved: true };
    case 'application-failure': return { ...current, applicationObservation: 'failure' };
    case 'application-partial': return { ...current, applicationObservation: 'partial' };
    case 'protocol-invalid': return { ...current, applicationObservation: 'invalid' };
  }
}

export function executionOutcome(current: ExecutionObservation) {
  const state = !current.attempted ? 'not-dispatched' : current.responseObserved ? 'upstream-response-observed' : 'outcome-unknown';
  const externalOutcome = current.attempted ? 'unknown' : 'not-dispatched';
  return { state, externalOutcome, applicationObservation: current.applicationObservation } as const;
}
