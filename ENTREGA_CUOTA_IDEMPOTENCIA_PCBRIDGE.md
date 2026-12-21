# Informe de entrega — Cuota, idempotencia y estado real del PC Bridge

**Rama:** `fix/apollo-update-release` (HEAD `c3b7c01`)
**Estado:** cambios locales sin commitear. Sin despliegues, commits, pushes, login ni llamadas al Worker.
**Latch del Bridge:** sin modificar (pendiente de confirmación de staging).

---

## Resumen de lo implementado

### 1. Reserva de cuota en un único punto (`runTurnWithAdmission`)

**Punto único de admisión:** `#executeTurn` en `apps/agent/src/agents/apollo.ts` es el único embudo antes de cualquier inferencia. Llama a `runTurnWithAdmission` (definido en `apps/agent/src/usage/turn-admission.ts`) con `this.#accountId` y la política resuelta del entorno.

**Idempotencia por ID:**
- El identificador del turno se resuelve con `resolveTurnRequestId()`: prefiere `request_id` (escritorio), cae a `client_turn_id` (Android), y genera `turn-<uuid>` si falta alguno.
- El `accountId` sale del DO (Durable Object), nunca del mensaje del cliente, así que el límite queda acotado a la cuenta autenticada.
- `admitTurnForInference()` opera en un solo bloque síncrono (sin `await` entre chequeo, reserva e inserción), evitando carreras entre turnos simultáneos de la misma cuenta.
- Tabla nueva `turn_admissions` con `event_id`, `account_id`, `request_id`, `admitted_at`, `finished_at`, `outcome`, incluida en `APOLLO_SCHEMA_STATEMENTS`.

**Respuestas al cliente sin "exactamente una vez":**
- `turn_in_progress` si el turno sigue en curso (< 15 min desde la admisión).
- `turn_already_processed` si ya terminó o es demasiado viejo (> 15 min).
- Nunca se reproduce la respuesta original (el servidor no la conserva).
- Un rechazo por cuota no reclama el `request_id`; al vencer el plazo el mismo ID puede admitirse de nuevo.

### 2. `retry_after_ms` en el rechazo de cuota

**Servidor:** `reserveTurnUsage` calcula `retryAfterMs` desde el evento más antiguo que debe expirar (`created_at + 60_000 - now`) y lo devuelve en la admisión rechazada. `#executeTurn` lo emite en el frame `error` con código `quota_exceeded`.

**Schema:** `error.retry_after_ms` es `z.number().int().positive().optional()` en `apps/agent/src/protocol/schema.ts`.

**Clientes:**
- **Android** (`TurnError.kt`): `describe(code, message, retryAfterMs)` con redondeo hacia arriba (`(ms + 999) / 1000`). Si el campo falta, dice "El servidor no indicó cuánto falta" sin inventar tiempo. Categorías nuevas `TURN_IN_PROGRESS` y `TURN_ALREADY_PROCESSED`.
- **Windows** (`turnError.ts`): `describeTurnError(code, message, retryAfterMs)` con `Math.ceil(ms / 1000)` segundos. Si el campo falta, no aparece cifra de segundos. Categorías `turn_in_progress` y `turn_already_processed`.

### 3. Estado real del PC Bridge

**Rust (`pcbridge.rs`):**
- `should_start_bridge(running, authorization_rejected)` evita abrir un segundo cliente si el loop vive o si hubo rechazo de autorización.
- `record_authorization_rejection()` pone `connected=false`, `authorization_rejected=true`, `running=false`.
- `pcbridge_status` command expone `authorization_rejected` en la respuesta.

**UI Desktop:**
- `pcBridgeStatus.ts` (nuevo): `describePcBridgeStatus()` da prioridad a `authorization_rejected` sobre `connected`. Nunca devuelve "Conectado" si hay rechazo.
- `SettingsWindow.tsx`: fila `PcBridgeStatusRow` en `ConnectionPage` que consulta `pcbridge_status` cada 2s.
- `App.tsx`: indicador "PC no autorizado" en el sidebar cuando `authorization_rejected` es true.
- `useTauri.ts`: `pcbridgeStatus` invoca el comando con el campo `authorization_rejected`.

---

## Archivos tocados (esta tarea)

### Nuevos (4)
| Archivo | Propósito |
|---|---|
| `apps/agent/src/usage/turn-admission.ts` | Admisión idempotente, tabla `turn_admissions`, `runTurnWithAdmission` |
| `apps/agent/src/usage/__tests__/turn-admission.spec.ts` | 12 pruebas con reloj/SQL falsos |
| `apps/desktop/ui/src/components/Settings/pcBridgeStatus.ts` | Estado visible puro del PC Bridge |
| `apps/desktop/ui/src/components/Settings/pcBridgeStatus.test.ts` | 6 pruebas con respuestas simuladas |

### Modificados (25)
| Archivo | Cambio relevante |
|---|---|
| `apps/agent/src/agents/apollo.ts` | `#executeTurn` usa `runTurnWithAdmission`; emite `retry_after_ms` y códigos de duplicado |
| `apps/agent/src/agents/schema.ts` | Incluye `createTurnAdmissionTableStatement` en `APOLLO_SCHEMA_STATEMENTS` |
| `apps/agent/src/agents/__tests__/schema.spec.ts` | Espera tabla `turn_admissions` |
| `apps/agent/src/protocol/schema.ts` | `error.retry_after_ms` opcional |
| `apps/agent/src/usage/usage.ts` | `reserveTurnUsage` devuelve `retryAfterMs`; `describeTurnQuotaRejection` sin inventar plazo |
| `apps/desktop/ui/src/components/Chat/turnError.ts` | Categorías `turn_in_progress`/`turn_already_processed`; `retryAfterMs` en segundos |
| `apps/desktop/ui/src/components/Chat/turnError.test.ts` | 6 pruebas nuevas (plazo, sin plazo, duplicados) |
| `apps/desktop/ui/src/components/Settings/SettingsWindow.tsx` | `PcBridgeStatusRow` en `ConnectionPage` |
| `apps/desktop/ui/src/components/App/App.tsx` | Estado del Bridge en sidebar; "PC no autorizado" |
| `apps/desktop/ui/src/hooks/useTauri.ts` | `pcbridgeStatus` incluye `authorization_rejected` |
| `apps/desktop/src-tauri/src/pcbridge.rs` | `should_start_bridge`, `record_authorization_rejection`, pruebas |
| `apps/desktop/src-tauri/src/commands.rs` | `pcbridge_status` expone `authorization_rejected`; logout detiene Bridge |
| `apps/desktop/src-tauri/src/lib.rs` | Detiene Bridge y CloudCore al salir |
| `apps/mobile/app/src/main/java/com/apollo/mobile/conversation/TurnError.kt` | `retryAfterMs`, categorías duplicados, `waitText` sin inventar |
| `apps/mobile/app/src/main/java/com/apollo/mobile/conversation/owner.kt` | Pasa `retryAfterMs`; `nextLocalTurnId` con secuencia para evitar colisiones |
| `apps/mobile/app/src/main/java/com/apollo/mobile/conversation/protocol.kt` | Parsea `retry_after_ms` en `ConversationInbound` |
| `apps/mobile/app/src/test/java/com/apollo/mobile/conversation/TurnErrorTest.kt` | 4 pruebas nuevas (plazo, sin plazo, duplicados) |
| `apps/mobile/app/src/test/java/com/apollo/mobile/ConversationTest.kt` | Pruebas de parseo de `retry_after_ms` |
| `apps/mobile/app/src/test/java/com/apollo/mobile/bridge/ConversationWebEventAdapterTest.kt` | IDs con secuencia (`turn-10-1`, `turn-20-1`, `turn-20-2`) |

### Archivos preexistentes modificados (no parte de esta tarea, no tocar)
Estos ya estaban modificados en el árbol de trabajo antes de esta tarea y no están relacionados con la cuota/estado del Bridge:
- `apps/agent/src/configuration/testing.ts`
- `apps/agent/src/http/fetch.ts`
- `apps/agent/src/rates/dollar.ts`
- `apps/agent/src/voice/gemini.ts`
- `apps/agent/src/agents/runtime.ts`
- `apps/agent/src/voice/workersai.ts`

---

## Pruebas y resultados

| Suite | Resultado | Detalle |
|---|---|---|
| Agent typecheck (`tsc -p tsconfig.json`) | ✅ OK | exit code 0 |
| Agent `bun test` | ✅ 1411 pass / 0 fail | 4327 expect() calls, 145 archivos |
| Desktop UI `bun test src` | ✅ 63 pass / 0 fail | 143 expect() calls, 6 archivos |
| Desktop UI `bun run build` | ✅ Build OK | Advertencia de chunk >500 kB (no es error) |
| Rust `cargo test --lib` | ✅ 112 passed / 0 failed | Incluye `pcbridge::tests::una_reconexion_no_abre_un_segundo_cliente` y `un_rechazo_de_autorizacion_deja_el_estado_visible_en_no_autorizado` |
| Android `:app:testStagingDebugUnitTest` | ✅ BUILD SUCCESSFUL | `TurnErrorTest`, `ConversationTest`, `ConversationWebEventAdapterTest` (requiere `ANDROID_HOME=C:\Users\Admin\AppData\Local\Android\Sdk`) |

### Pruebas incluidas (por escenario requerido)

| Escenario | Prueba | Archivo |
|---|---|---|
| Envío normal | `un envío normal se admite y ejecuta la inferencia una sola vez` | `turn-admission.spec.ts` |
| Repetición del mismo ID | `la repetición del mismo ID no crea otra inferencia ni otra solicitud` | `turn-admission.spec.ts` |
| Turno en curso | `el mismo ID en curso responde in_progress y no infiere dos veces` | `turn-admission.spec.ts` |
| Turno colgado (>15 min) | `un turno en curso demasiado viejo se informa processed` | `turn-admission.spec.ts` |
| Dos IDs distintos | `dos IDs distintos son dos turnos y consumen dos solicitudes` | `turn-admission.spec.ts` |
| Rechazo por cuota | `el rechazo por cuota no infiere y devuelve el tiempo restante exacto` | `turn-admission.spec.ts` |
| Reintento tras vencimiento | `el turno rechazado puede reintentarse con el mismo ID al vencer el plazo` | `turn-admission.spec.ts` |
| Plazo exacto en segundos | `muestraElPlazoExactoEnSegundosCuandoElServidorLoManda` (Android) | `TurnErrorTest.kt` |
| Sin plazo inventado | `noInventaUnPlazoSiElCampoNoLlega` (Android) | `TurnErrorTest.kt` |
| Plazo exacto Windows | `muestra el plazo exacto en segundos cuando el servidor lo manda` | `turnError.test.ts` |
| Sin plazo Windows | `no inventa un plazo si el campo no llega` | `turnError.test.ts` |
| PC Bridge rechazo manda | `un rechazo de autorización manda sobre un connected viejo` | `pcBridgeStatus.test.ts` |
| No segundo cliente | `una_reconexion_no_abre_un_segundo_cliente_mientras_el_primero_vive` | `pcbridge.rs` |

---

## Fallos locales vs bloqueos de staging

### Fallos locales (resueltos, todos pasan)
Ninguno. Todas las suites locales pasan con 0 fallos.

### Bloqueos que requieren confirmación de staging (no modificados)
1. **Cambio del latch / re-login del Bridge:** requiere lectura autorizada de staging para confirmar asociación, revocación y versión activa del dispositivo. No se enroló, transfirió ni reasoció nada.
2. **PC Bridge en producción/staging:** no se probó contra el Worker real; solo pruebas con respuestas simuladas.
3. **Validación física de Android:** micrófono, wake word y PC Bridge no validados en dispositivo real ni emulador.
4. **Firma Tauri:** `TAURI_SIGNING_PRIVATE_KEY` ausente; solo el administrador puede firmar.

---

## Artifactos no rastreados preexistentes (no limpiar)
- `.cache/`
- `apps/mobile/app/src/main/assets/`
- `apps/mobile/webapp/.codex-build-auth-restore-*`
- `apps/mobile/webapp/dist-android*`
- `scripts/verify-tauri-signing-key.mjs`

No se usaron `git reset`, `git clean` ni se eliminó ningún artefacto existente.
