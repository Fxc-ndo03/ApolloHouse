import { z } from 'zod';

import { capabilityNameSchema } from '@/devices/capability';
import { deviceIdSchema } from '@/devices/identity';

export const deskUiStateSchema = z.enum([
  'idle',
  'listening',
  'thinking',
  'confirm',
  'speaking',
  'focus',
  'dashboard',
  'alarming',
]);

export type DeskUiStateName = z.infer<typeof deskUiStateSchema>;

export const deskFaceEmotionSchema = z.enum([
  'neutral',
  'curious',
  'focused',
  'questioning',
  'talking',
  'calm',
]);

export type DeskFaceEmotionName = z.infer<typeof deskFaceEmotionSchema>;

export const deviceGestureSchema = z.enum([
  'tap',
  'double_tap',
  'swipe_left',
  'swipe_right',
]);

export const deskSoundEffectSchema = z.enum(['ding', 'chime', 'error', 'low_battery']);

export type DeskSoundEffectName = z.infer<typeof deskSoundEffectSchema>;

export const confirmCloseReasonSchema = z.enum(['resolved', 'expired', 'orphaned']);

export type ConfirmCloseReasonName = z.infer<typeof confirmCloseReasonSchema>;

export const deviceToServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    deviceId: z.string().min(1),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('hold_start'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('hold_end'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('wake'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('audio_end'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('listen_cancel'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('gesture'),
    gesture: deviceGestureSchema,
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('confirm'),
    ok: z.boolean(),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('text_input'),
    text: z.string().min(1),
    ts: z.number().int().nonnegative(),
    request_id: z.string().optional(),
    client_turn_id: z.string().optional(),
    generation: z.number().int().optional(),
    tts: z
      .object({
        provider: z.enum(['cloudflare', 'gemini']).optional(),
        voice: z.string().optional(),
        language: z.string().optional(),
        speed: z.number().min(0.5).max(2.0).optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('abort'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('telemetry'),
    battery: z.number().int().nonnegative().max(100).optional(),
    charging: z.boolean().optional(),
    volume: z.number().int().nonnegative().optional(),
    wifiRssi: z.number().int().optional(),
    firmwareVersion: z.string().min(1).optional(),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('mcp'),
    payload: z.object({
      jsonrpc: z.literal('2.0'),
      id: z.number().int(),
      result: z.unknown().optional(),
      error: z
        .object({
          code: z.number().int().optional(),
          message: z.string().min(1),
        })
        .optional(),
    }),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('playback_ack'),
    sequence: z.number().int().nonnegative(),
    playedMilliseconds: z.number().int().nonnegative(),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('alarm_dismiss'),
    id: z.string().min(1),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('set_response_output_target'),
    target: z.enum(['pc', 'server']),
    ts: z.number().int().nonnegative(),
  }),
]);

export type DeviceToServerMessage = z.infer<typeof deviceToServerMessageSchema>;
export type ServerToDeviceMessage = z.infer<typeof serverToDeviceMessageSchema>;

export const serverToDeviceMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ui_state'),
    state: deskUiStateSchema,
    speechMode: z.string().min(1),
    caption: z.string().optional(),
    focusRemainingSec: z.number().int().nonnegative().optional(),
    // Epoch seconds: ui_state pushes are event-driven, so the device needs the
    // whole window to count down locally between pushes.
    focusStartedAt: z.number().int().nonnegative().optional(),
    focusEndsAt: z.number().int().nonnegative().optional(),
    emotion: deskFaceEmotionSchema.optional(),
    accentColor: z.string().optional(),
  }),
  z.object({
    type: z.literal('confirm_request'),
    id: z.string().min(1),
    summary: z.string().min(1),
    expiresAt: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('confirm_close'),
    id: z.string().min(1),
    reason: confirmCloseReasonSchema,
  }),
  z.object({
    type: z.literal('tts_start'),
    format: z.enum(['mp3', 'wav', 'pcm']),
    // Optional since tts_end closes runs; firmware before 2.7.0 treats a
    // missing total as an empty run, so keep sending it whenever it is known.
    bytes: z.number().int().nonnegative().optional(),
    sequence: z.number().int().nonnegative().optional(),
    sampleRate: z.number().int().positive().optional(),
    channels: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('tts_end'),
  }),
  z.object({
    type: z.literal('tts_aborted'),
  }),
  z.object({
    type: z.literal('timer'),
    // Epoch seconds; both absent means clear whatever arc is showing.
    endsAt: z.number().int().nonnegative().optional(),
    durationSeconds: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('turn_end'),
    expectsReply: z.boolean(),
  }),
  z.object({
    type: z.literal('error'),
    code: z.string().min(1),
    message: z.string().min(1),
    // Plazo real hasta que el turno rechazado pueda reintentarse. Opcional:
    // si el servidor no lo sabe, el cliente no debe inventar una duracion.
    retry_after_ms: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('dashboard'),
    clock: z.object({
      timezone: z.string().min(1),
      isoNow: z.string().min(1),
    }),
    weather: z.object({
      locationLabel: z.string().min(1),
      temperatureC: z.number(),
      conditionLabel: z.string().min(1),
      updatedAt: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('background_result'),
    summary: z.string().min(1),
    prompt: z.string().min(1),
    documentKey: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('reminder'),
    message: z.string().min(1),
  }),
  z.object({
    type: z.literal('play_effect'),
    name: deskSoundEffectSchema,
  }),
  z.object({
    type: z.literal('mcp'),
    payload: z.object({
      jsonrpc: z.literal('2.0'),
      // The device's McpServer silently drops string ids, so the integer
      // constraint here is what keeps every request answerable.
      id: z.number().int(),
      method: z.string().min(1),
      params: z.record(z.unknown()).optional(),
    }),
  }),
  z.object({
    type: z.literal('alarm_ring'),
    id: z.string().min(1),
    label: z.string().optional(),
  }),
  z.object({
    type: z.literal('text_response_chunk'),
    text: z.string().min(1),
  }),
  z.object({
    type: z.literal('text_response_end'),
  }),
  z.object({
    type: z.literal('set_response_output_target'),
    target: z.enum(['pc', 'server']),
    ts: z.number().int().nonnegative(),
  }),
]);

export function encodeServerToDeviceMessage(message: ServerToDeviceMessage): string {
  return JSON.stringify(serverToDeviceMessageSchema.parse(message));
}

export function parseDeviceToServerMessage(
  rawMessageText: string,
): DeviceToServerMessage {
  return deviceToServerMessageSchema.parse(JSON.parse(rawMessageText));
}

export const pcToServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    hostname: z.string().min(1),
    ts: z.number().int().nonnegative(),
    // BLOCK 5: identidad y contrato del cliente. Opcionales para no romper los
    // clientes actuales: si no llegan, el worker aplica la política legacy
    // (LEGACY_PROTOCOL_VERSION + capabilities desktop implementadas).
    protocolVersion: z.number().int().positive().optional(),
    capabilities: z.array(capabilityNameSchema).max(64).optional(),
    // FASE 2.4: identidad persistente de la instalación (`desktop:<uuid>`).
    // Opcional: clientes legacy siguen identificándose por hostname. El
    // servidor NUNCA confía en él para autorizar: lo valida contra el binding
    // del registro (cuenta + no revocado) cuando hay sesión de cuenta.
    deviceId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('command_result'),
    id: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('pong'),
    ts: z.number().int().nonnegative(),
  }),
]);

export const serverToPcMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('apps_list'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('apps_open'),
    id: z.string().min(1),
    appName: z.string().min(1),
    args: z.string().optional(),
  }),
  z.object({
    type: z.literal('apps_focus'),
    id: z.string().min(1),
    appName: z.string().min(1),
  }),
  z.object({
    type: z.literal('apps_close'),
    id: z.string().min(1),
    appName: z.string().min(1),
  }),
  z.object({
    type: z.literal('lock_screen'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('spotify_play'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('spotify_pause'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('spotify_next'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('spotify_previous'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('spotify_get_state'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('tts_start'),
    format: z.enum(['mp3', 'wav', 'pcm']),
    bytes: z.number().int().nonnegative().optional(),
    sequence: z.number().int().nonnegative().optional(),
    sampleRate: z.number().int().positive().optional(),
    channels: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('tts_end'),
  }),
  z.object({
    type: z.literal('tts_aborted'),
  }),
  z.object({
    type: z.literal('turn_end'),
    expectsReply: z.boolean(),
  }),
  z.object({
    type: z.literal('play_effect'),
    name: deskSoundEffectSchema,
  }),
  z.object({
    type: z.literal('confirm_request'),
    id: z.string().min(1),
    summary: z.string().min(1),
    expiresAt: z.number().int().nonnegative(),
  }),
]);

export function encodeServerToPcMessage(message: ServerToPcMessage): string {
  return JSON.stringify(serverToPcMessageSchema.parse(message));
}

export function parsePcToServerMessage(rawMessageText: string): PcToServerMessage {
  return pcToServerMessageSchema.parse(JSON.parse(rawMessageText));
}

export type PcToServerMessage = z.infer<typeof pcToServerMessageSchema>;
export type PcToServerHelloMessage = Extract<PcToServerMessage, { type: 'hello' }>;
export type ServerToPcMessage = z.infer<typeof serverToPcMessageSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Payload de mobile.notifications (Block 9).
//
// Es el contrato del peer: lo que el mobile recibe y lo que devuelve. Mínimo y
// explícito a propósito — sin campos especulativos. El peer valida el mismo
// schema que el Worker, así que un cliente viejo o malicioso no puede colar
// campos extra.
// ─────────────────────────────────────────────────────────────────────────────
// strict(): un cliente que manda campos de más es un cliente con otra versión.
// Es preferible que el peer lo rechace a que cada lado invente campos.
export const mobileNotificationPayloadSchema = z
  .object({
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(500),
  })
  .strict();

export type MobileNotificationPayload = z.infer<typeof mobileNotificationPayloadSchema>;

export type MobileCommandResult = MobileNotificationPayload;

// ─────────────────────────────────────────────────────────────────────────────
// Mobile transport (Block 8 §2).
//
// Mismo concepto de handshake que el desktop: el cliente se presenta con su
// identidad y sus capabilities, y el Worker decide si esa identidad vale. Lo que
// cambia es que mobile NO tiene hostname, así que deviceId es obligatorio y
// tiene que venir estructurado ('mobile:<valor>').
//
// 'capabilities' se parsea como lista de strings, no de capabilityName: un
// cliente puede anunciar un nombre que este Worker todavía no conoce y eso se
// IGNORA explícitamente en vez de tirar la sesión (devices/mobile.ts).
// ─────────────────────────────────────────────────────────────────────────────
export const mobileToServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    deviceId: deviceIdSchema,
    deviceType: z.literal('mobile'),
    protocolVersion: z.number().int().positive(),
    capabilities: z.array(z.string().min(1)).max(64).optional(),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('heartbeat'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('command_result'),
    requestId: z.string().min(1).max(128),
    capability: capabilityNameSchema,
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().max(512).optional(),
    clientTurnId: z.string().min(1).max(128).optional(),
    generation: z.number().int().nonnegative().optional(),
    ts: z.number().int().nonnegative(),
  }),
]);

export const serverToMobileMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello_accepted'),
    deviceId: deviceIdSchema,
    protocolVersion: z.number().int().positive(),
    availableCapabilities: z.array(capabilityNameSchema).max(64),
    ignoredCapabilityCount: z.number().int().nonnegative(),
    heartbeatIntervalMilliseconds: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('hello_rejected'),
    reason: z.string().min(1),
  }),
  z.object({
    type: z.literal('heartbeat_probe'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('command'),
    requestId: z.string().min(1).max(128),
    capability: capabilityNameSchema,
    // BLOCK 11 §4: una capability puede tener varios comandos (mobile.alarm es
    // alarm_set y alarm_cancel) y el payload NO alcanza para distinguirlos sin
    // adivinar. El comando va explicito y se valida contra el commandList de la
    // capability. Opcional para no romper a los peers de Block 9, que mandan el
    // comando canonico y nada mas.
    command: z.string().min(1).max(48).optional(),
    payload: z.record(z.unknown()),
    clientTurnId: z.string().min(1).max(128).optional(),
    generation: z.number().int().nonnegative().optional(),
  }),
]);

export function parseMobileToServerMessage(
  rawMessageText: string,
): MobileToServerMessage {
  return mobileToServerMessageSchema.parse(JSON.parse(rawMessageText));
}

export function encodeServerToMobileMessage(message: ServerToMobileMessage): string {
  return JSON.stringify(serverToMobileMessageSchema.parse(message));
}

export type MobileToServerMessage = z.infer<typeof mobileToServerMessageSchema>;
export type MobileToServerHelloMessage = Extract<
  MobileToServerMessage,
  { type: 'hello' }
>;
export type ServerToMobileMessage = z.infer<typeof serverToMobileMessageSchema>;
