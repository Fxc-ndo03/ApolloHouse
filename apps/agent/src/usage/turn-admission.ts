/**
 * Admision idempotente de un turno.
 *
 * La reserva de cuota (`reserveTurnUsage`) ya impide cobrar dos veces el mismo
 * `request_id`. Este modulo agrega lo que la cuota no puede saber: en que fase
 * esta ese turno. Sin ese estado, una repeticion de transporte no se distingue
 * de un turno nuevo y volveria a ejecutar la inferencia (o se quedaria muda).
 *
 * Limites honestos:
 * - Se garantiza "como maximo una inferencia por cuenta + request_id" mientras
 *   la instancia conserve su SQLite.
 * - NO se garantiza "exactamente una vez": el servidor no guarda el texto de la
 *   respuesta, asi que una repeticion jamas puede recibir la respuesta original.
 *   Recibe un error explicito (`turn_in_progress` / `turn_already_processed`).
 * - Un turno rechazado por cuota no reclama su ID: al vencer el plazo el mismo
 *   ID puede admitirse.
 */

import { reserveTurnUsage, type UsagePolicy, type UsageSqlExecutor } from '@/usage/usage';

export const TURN_ADMISSION_TABLE_NAME = 'turn_admissions';

export const createTurnAdmissionTableStatement = `
  CREATE TABLE IF NOT EXISTS turn_admissions (
    event_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    admitted_at INTEGER NOT NULL,
    finished_at INTEGER,
    outcome TEXT
  );
  CREATE INDEX IF NOT EXISTS turn_admissions_account_time
    ON turn_admissions (account_id, admitted_at);
`;

/**
 * Un turno que sigue "en curso" mas que esto ya no puede estar infiriendo: la
 * instancia se reinicio o el proceso murio. Se responde `processed` para no
 * reejecutar la inferencia; el cliente puede mandar un mensaje nuevo.
 */
export const TURN_IN_PROGRESS_MAX_AGE_MS = 15 * 60_000;

export type TurnAdmission =
  | { readonly status: 'accepted'; readonly eventId: string }
  | { readonly status: 'duplicate'; readonly phase: 'in_progress' | 'processed' }
  | {
      readonly status: 'rejected';
      readonly limit: string;
      readonly retryAfterMs?: number;
    };

export type TurnAdmissionInput = {
  readonly accountId: string;
  readonly requestId: string;
  readonly policy: UsagePolicy;
  readonly now: number;
};

/**
 * Una sola clave por cuenta autenticada. El `accountId` sale del DO, nunca del
 * mensaje del cliente, asi que dos cuentas no pueden colisionar aunque manden
 * el mismo `request_id`.
 */
export function turnAdmissionEventId(accountId: string, requestId: string): string {
  return `turn:${JSON.stringify([accountId, requestId])}`;
}

/**
 * Normaliza el identificador que llega del cliente.
 *
 * `request_id` es el nombre preferido (lo manda el escritorio). Android manda
 * `client_turn_id`; se acepta como respaldo. Si no llega ninguno, el servidor
 * genera uno con el mismo formato que el escritorio (`turn-<uuid>`) para que
 * todo turno tenga una clave estable durante su vida.
 */
export function resolveTurnRequestId(
  requestId?: string,
  clientTurnId?: string,
  generateUuid: () => string = () => crypto.randomUUID(),
): string {
  const preferred = requestId?.trim();
  if (preferred !== undefined && preferred.length > 0) {
    return preferred;
  }
  const fallback = clientTurnId?.trim();
  if (fallback !== undefined && fallback.length > 0) {
    return fallback;
  }
  return `turn-${generateUuid()}`;
}

/**
 * Admite el turno en un unico bloque sincrono: comprobar el estado, reservar
 * cuota e insertar la fila de fase no tienen `await` en el medio, asi que el
 * input gate del DO no puede intercalar otro mensaje.
 */
export function admitTurnForInference(
  executor: UsageSqlExecutor,
  input: TurnAdmissionInput,
): TurnAdmission {
  const eventId = turnAdmissionEventId(input.accountId, input.requestId);
  const existingRows = executor.execute(
    `SELECT finished_at, admitted_at FROM ${TURN_ADMISSION_TABLE_NAME}
     WHERE event_id = ? AND account_id = ?`,
    eventId,
    input.accountId,
  ) as readonly { finished_at: number | null; admitted_at: number }[];

  const existing = existingRows[0];
  if (existing !== undefined) {
    const finished = existing.finished_at !== null;
    const stale = input.now - Number(existing.admitted_at) > TURN_IN_PROGRESS_MAX_AGE_MS;
    return {
      status: 'duplicate',
      phase: finished || stale ? 'processed' : 'in_progress',
    };
  }

  const reservation = reserveTurnUsage(executor, {
    accountId: input.accountId,
    requestId: input.requestId,
    policy: input.policy,
    now: input.now,
  });
  if (reservation.status === 'rejected') {
    return reservation;
  }
  if (reservation.status === 'duplicate') {
    // La fila de cuota existe pero no la de admision: es un turno de una
    // version anterior o una admision interrumpida entre dos sentencias
    // sincronas. No se vuelve a inferir.
    return { status: 'duplicate', phase: 'processed' };
  }

  executor.execute(
    `INSERT INTO ${TURN_ADMISSION_TABLE_NAME}
       (event_id, account_id, request_id, admitted_at, finished_at, outcome)
     VALUES (?, ?, ?, ?, NULL, NULL)`,
    eventId,
    input.accountId,
    input.requestId,
    input.now,
  );
  return { status: 'accepted', eventId };
}

/** Marca el final del turno para que una repeticion posterior diga `processed`. */
export function settleTurnAdmission(
  executor: UsageSqlExecutor,
  input: {
    readonly eventId: string;
    readonly accountId: string;
    readonly outcome: 'processed' | 'failed';
    readonly now: number;
  },
): void {
  executor.execute(
    `UPDATE ${TURN_ADMISSION_TABLE_NAME}
        SET finished_at = ?, outcome = ?
      WHERE event_id = ? AND account_id = ? AND finished_at IS NULL`,
    input.now,
    input.outcome,
    input.eventId,
    input.accountId,
  );
}

export type TurnRunResult<Result> =
  | { readonly status: 'completed'; readonly value: Result }
  | Extract<TurnAdmission, { status: 'duplicate' }>
  | Extract<TurnAdmission, { status: 'rejected' }>;

/**
 * Punto unico que usa el agente: admite y solo entonces ejecuta la inferencia.
 *
 * Si la admision es duplicada o rechazada, `runInference` NO se invoca. Si la
 * inferencia falla, la fila queda `failed` y el error se propaga; una
 * repeticion del mismo ID no la reintenta.
 */
export async function runTurnWithAdmission<Result>(
  executor: UsageSqlExecutor,
  input: TurnAdmissionInput,
  runInference: () => Promise<Result>,
): Promise<TurnRunResult<Result>> {
  const admission = admitTurnForInference(executor, input);
  if (admission.status === 'duplicate') {
    return admission;
  }
  if (admission.status === 'rejected') {
    return admission;
  }
  try {
    const value = await runInference();
    settleTurnAdmission(executor, {
      eventId: admission.eventId,
      accountId: input.accountId,
      outcome: 'processed',
      now: input.now,
    });
    return { status: 'completed', value };
  } catch (error) {
    settleTurnAdmission(executor, {
      eventId: admission.eventId,
      accountId: input.accountId,
      outcome: 'failed',
      now: input.now,
    });
    throw error;
  }
}
