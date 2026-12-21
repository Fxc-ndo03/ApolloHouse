import { describe, expect, it } from 'bun:test';

import { Database } from 'bun:sqlite';

import {
  TURN_IN_PROGRESS_MAX_AGE_MS,
  admitTurnForInference,
  createTurnAdmissionTableStatement,
  resolveTurnRequestId,
  runTurnWithAdmission,
} from '@/usage/turn-admission';
import {
  createUsageTableStatement,
  resolveUsagePolicyFromEnvironment,
  type UsagePolicy,
} from '@/usage/usage';

const ACCOUNT_A = 'acc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ACCOUNT_B = 'acc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const START = Date.UTC(2026, 9, 12, 15, 0, 0);

/**
 * Almacenamiento falso: SQLite en memoria, sin staging ni D1. El reloj tambien
 * es falso: cada prueba pasa el instante exacto, nunca `Date.now()`.
 */
function createFakeStore() {
  const database = new Database(':memory:');
  database.run(createUsageTableStatement);
  database.run(createTurnAdmissionTableStatement);
  const executor = {
    execute(query: string, ...bindValues: unknown[]) {
      return database.prepare(query).all(...(bindValues as never[])) as Record<
        string,
        string | number | boolean | null
      >[];
    },
  };
  return { database, executor };
}

function policyWithRequestsPerMinute(requestsPerMinute: number): UsagePolicy {
  return resolveUsagePolicyFromEnvironment('free', {
    APOLLO_REQUESTS_PER_MINUTE: String(requestsPerMinute),
  });
}

function countTurnRows(database: Database): { requests: number; rows: number } {
  const row = database
    .prepare(
      'SELECT COALESCE(SUM(requests), 0) AS requests, COUNT(*) AS rows FROM usage_events',
    )
    .get() as { requests: number; rows: number };
  return { requests: Number(row.requests), rows: Number(row.rows) };
}

describe('admisión idempotente del turno', () => {
  it('un envío normal se admite y ejecuta la inferencia una sola vez', async () => {
    const { database, executor } = createFakeStore();
    let inferenceCount = 0;

    const result = await runTurnWithAdmission(
      executor,
      {
        accountId: ACCOUNT_A,
        requestId: 'turn-normal',
        policy: policyWithRequestsPerMinute(1),
        now: START,
      },
      async () => {
        inferenceCount += 1;
        return 'respuesta';
      },
    );

    expect(result).toEqual({ status: 'completed', value: 'respuesta' });
    expect(inferenceCount).toBe(1);
    expect(countTurnRows(database)).toEqual({ requests: 1, rows: 1 });
  });

  it('la repetición del mismo ID no crea otra inferencia ni otra solicitud', async () => {
    const { database, executor } = createFakeStore();
    let inferenceCount = 0;
    const run = () =>
      runTurnWithAdmission(
        executor,
        {
          accountId: ACCOUNT_A,
          requestId: 'turn-repetido',
          policy: policyWithRequestsPerMinute(1),
          now: START,
        },
        async () => {
          inferenceCount += 1;
          return 'original';
        },
      );

    expect((await run()).status).toBe('completed');
    const repeated = await runTurnWithAdmission(
      executor,
      {
        accountId: ACCOUNT_A,
        requestId: 'turn-repetido',
        policy: policyWithRequestsPerMinute(1),
        now: START + 1_000,
      },
      async () => {
        inferenceCount += 1;
        return 'no debería ejecutarse';
      },
    );

    // El servidor no conserva la respuesta: la repetición recibe un estado
    // explícito, no una copia de la respuesta original.
    expect(repeated).toEqual({ status: 'duplicate', phase: 'processed' });
    expect(inferenceCount).toBe(1);
    expect(countTurnRows(database)).toEqual({ requests: 1, rows: 1 });
  });

  it('el mismo ID en curso responde in_progress y no infiere dos veces', async () => {
    const { executor } = createFakeStore();
    let inferenceCount = 0;
    let finishInference: (value: string) => void = () => {};
    const pendingInference = new Promise<string>((resolve) => {
      finishInference = resolve;
    });

    const firstRun = runTurnWithAdmission(
      executor,
      {
        accountId: ACCOUNT_A,
        requestId: 'turn-en-curso',
        policy: policyWithRequestsPerMinute(1),
        now: START,
      },
      async () => {
        inferenceCount += 1;
        return pendingInference;
      },
    );

    const whileRunning = await runTurnWithAdmission(
      executor,
      {
        accountId: ACCOUNT_A,
        requestId: 'turn-en-curso',
        policy: policyWithRequestsPerMinute(1),
        now: START + 1_000,
      },
      async () => {
        inferenceCount += 1;
        return 'no debería ejecutarse';
      },
    );

    expect(whileRunning).toEqual({ status: 'duplicate', phase: 'in_progress' });
    expect(inferenceCount).toBe(1);

    finishInference('terminó');
    expect(await firstRun).toEqual({ status: 'completed', value: 'terminó' });
  });

  it('un turno en curso demasiado viejo se informa processed para no reejecutar', async () => {
    const { executor } = createFakeStore();
    // Simula una instancia que murió después de admitir y antes de terminar.
    const admission = admitTurnForInference(executor, {
      accountId: ACCOUNT_A,
      requestId: 'turn-colgado',
      policy: policyWithRequestsPerMinute(1),
      now: START,
    });
    expect(admission.status).toBe('accepted');

    const stale = await runTurnWithAdmission(
      executor,
      {
        accountId: ACCOUNT_A,
        requestId: 'turn-colgado',
        policy: policyWithRequestsPerMinute(1),
        now: START + TURN_IN_PROGRESS_MAX_AGE_MS + 1,
      },
      async () => 'no debería ejecutarse',
    );

    expect(stale).toEqual({ status: 'duplicate', phase: 'processed' });
  });

  it('dos IDs distintos son dos turnos y consumen dos solicitudes', async () => {
    const { database, executor } = createFakeStore();
    const policy = policyWithRequestsPerMinute(2);
    let inferenceCount = 0;

    for (const requestId of ['turn-uno', 'turn-dos']) {
      const result = await runTurnWithAdmission(
        executor,
        { accountId: ACCOUNT_A, requestId, policy, now: START + inferenceCount * 1_000 },
        async () => {
          inferenceCount += 1;
          return requestId;
        },
      );
      expect(result.status).toBe('completed');
    }

    expect(inferenceCount).toBe(2);
    expect(countTurnRows(database)).toEqual({ requests: 2, rows: 2 });
  });

  it('dos admisiones simultáneas con la misma cuenta y el mismo ID: solo una ejecuta la inferencia', async () => {
    const { executor } = createFakeStore();
    let inferenceCount = 0;

    const [first, second] = await Promise.all([
      runTurnWithAdmission(
        executor,
        {
          accountId: ACCOUNT_A,
          requestId: 'turn-concurrente',
          policy: policyWithRequestsPerMinute(10),
          now: START,
        },
        async () => {
          inferenceCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return 'resultado-primero';
        },
      ),
      runTurnWithAdmission(
        executor,
        {
          accountId: ACCOUNT_A,
          requestId: 'turn-concurrente',
          policy: policyWithRequestsPerMinute(10),
          now: START + 1,
        },
        async () => {
          inferenceCount += 1;
          return 'no debería ejecutarse';
        },
      ),
    ]);

    const statuses = [first.status, second.status].toSorted();
    expect(statuses).toEqual(['completed', 'duplicate']);
    expect(inferenceCount).toBe(1);

    const completed = first.status === 'completed' ? first : second;
    expect(completed).toEqual({ status: 'completed', value: 'resultado-primero' });
  });

  it('el mismo request_id en dos cuentas no colisiona', async () => {
    const { database, executor } = createFakeStore();
    const policy = policyWithRequestsPerMinute(2);

    for (const accountId of [ACCOUNT_A, ACCOUNT_B]) {
      const result = await runTurnWithAdmission(
        executor,
        { accountId, requestId: 'turn-compartido', policy, now: START },
        async () => 'ok',
      );
      expect(result.status).toBe('completed');
    }

    expect(countTurnRows(database)).toEqual({ requests: 2, rows: 2 });
  });

  it('el rechazo por cuota no infiere y devuelve el tiempo restante exacto', async () => {
    const { database, executor } = createFakeStore();
    const policy = policyWithRequestsPerMinute(1);
    let inferenceCount = 0;

    await runTurnWithAdmission(
      executor,
      { accountId: ACCOUNT_A, requestId: 'turn-base', policy, now: START },
      async () => {
        inferenceCount += 1;
        return 'ok';
      },
    );

    const rejected = await runTurnWithAdmission(
      executor,
      {
        accountId: ACCOUNT_A,
        requestId: 'turn-rechazado',
        policy,
        now: START + 57_500,
      },
      async () => {
        inferenceCount += 1;
        return 'no debería ejecutarse';
      },
    );

    expect(rejected).toEqual({
      status: 'rejected',
      limit: 'requestsPerMinute',
      retryAfterMs: 2_500,
    });
    expect(inferenceCount).toBe(1);
    expect(countTurnRows(database)).toEqual({ requests: 1, rows: 1 });
  });

  it('el turno rechazado puede reintentarse con el mismo ID al vencer el plazo', async () => {
    const { database, executor } = createFakeStore();
    const policy = policyWithRequestsPerMinute(1);
    let inferenceCount = 0;

    await runTurnWithAdmission(
      executor,
      { accountId: ACCOUNT_A, requestId: 'turn-base', policy, now: START },
      async () => {
        inferenceCount += 1;
        return 'ok';
      },
    );

    const rejected = await runTurnWithAdmission(
      executor,
      { accountId: ACCOUNT_A, requestId: 'turn-reintento', policy, now: START + 30_000 },
      async () => {
        inferenceCount += 1;
        return 'no debería ejecutarse';
      },
    );
    expect(rejected.status).toBe('rejected');

    // El rechazo no reclama el ID: exactamente al vencer los 60 s, el mismo ID
    // se admite y recién ahí corre la inferencia.
    const retried = await runTurnWithAdmission(
      executor,
      { accountId: ACCOUNT_A, requestId: 'turn-reintento', policy, now: START + 60_000 },
      async () => {
        inferenceCount += 1;
        return 'ok';
      },
    );

    expect(retried.status).toBe('completed');
    expect(inferenceCount).toBe(2);
    expect(countTurnRows(database)).toEqual({ requests: 2, rows: 2 });
  });
});

describe('identificador del turno', () => {
  it('prefiere request_id y cae a client_turn_id', () => {
    expect(resolveTurnRequestId('turn-escritorio', 'turn-android')).toBe(
      'turn-escritorio',
    );
    expect(resolveTurnRequestId(undefined, 'turn-android')).toBe('turn-android');
    expect(resolveTurnRequestId('  ', ' turn-android ')).toBe('turn-android');
  });

  it('genera un ID con el formato del escritorio cuando no llega ninguno', () => {
    expect(resolveTurnRequestId(undefined, undefined, () => 'uuid-fijo')).toBe(
      'turn-uuid-fijo',
    );
  });
});
