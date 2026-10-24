/**
 * Estado visible del PC Bridge.
 *
 * La fuente es `pcbridge_status`, no el estado de CloudCore: el chat puede
 * estar online mientras el companion de esta PC fue rechazado. Si el handshake
 * termino en 401/403/1008, `authorization_rejected` manda sobre cualquier
 * `connected` viejo: la UI nunca debe decir "Conectado" en ese caso.
 */

export interface PcBridgeStatus {
  readonly running: boolean;
  readonly connected: boolean;
  readonly authorization_rejected: boolean;
}

export type PcBridgeStatusTone = 'ok' | 'warn' | 'error' | 'muted';

export interface PcBridgeStatusView {
  readonly label: 'Conectado' | 'Conectando' | 'No autorizado' | 'No disponible';
  readonly tone: PcBridgeStatusTone;
  readonly detail: string;
}

export function describePcBridgeStatus(
  status: PcBridgeStatus | null | undefined,
): PcBridgeStatusView {
  if (!status) {
    return {
      label: 'No disponible',
      tone: 'muted',
      detail: 'No se pudo leer el estado del PC Bridge.',
    };
  }
  if (status.authorization_rejected) {
    return {
      label: 'No autorizado',
      tone: 'error',
      detail:
        'El Worker rechazó la autorización de esta PC. No se reintenta hasta corregir el vínculo o la sesión.',
    };
  }
  if (status.connected) {
    return {
      label: 'Conectado',
      tone: 'ok',
      detail: 'El companion de esta PC está conectado al Worker.',
    };
  }
  if (status.running) {
    return {
      label: 'Conectando',
      tone: 'warn',
      detail: 'El companion de esta PC está abriendo la conexión.',
    };
  }
  return {
    label: 'No disponible',
    tone: 'muted',
    detail: 'El companion de esta PC no está activo.',
  };
}
