import { describe, expect, it } from 'bun:test';

import { describePcBridgeStatus } from './pcBridgeStatus';

describe('describePcBridgeStatus', () => {
  it('un rechazo de autorización manda sobre un connected viejo', () => {
    const view = describePcBridgeStatus({
      running: true,
      connected: true,
      authorization_rejected: true,
    });
    expect(view.label).toBe('No autorizado');
    expect(view.label).not.toBe('Conectado');
    expect(view.tone).toBe('error');
  });

  it('un rechazo con el loop detenido sigue siendo No autorizado', () => {
    const view = describePcBridgeStatus({
      running: false,
      connected: false,
      authorization_rejected: true,
    });
    expect(view.label).toBe('No autorizado');
  });

  it('solo dice Conectado si conectado y no rechazado', () => {
    expect(
      describePcBridgeStatus({
        running: true,
        connected: true,
        authorization_rejected: false,
      }).label,
    ).toBe('Conectado');
  });

  it('mientras abre la conexión dice Conectando, no Conectado', () => {
    const view = describePcBridgeStatus({
      running: true,
      connected: false,
      authorization_rejected: false,
    });
    expect(view.label).toBe('Conectando');
    expect(view.label).not.toBe('Conectado');
  });

  it('sin proceso dice No disponible', () => {
    expect(
      describePcBridgeStatus({
        running: false,
        connected: false,
        authorization_rejected: false,
      }).label,
    ).toBe('No disponible');
  });

  it('si la invocación falla no inventa Conectado', () => {
    expect(describePcBridgeStatus(null).label).toBe('No disponible');
    expect(describePcBridgeStatus(undefined).label).toBe('No disponible');
  });
});
