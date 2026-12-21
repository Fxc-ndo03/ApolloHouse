package com.apollo.mobile.conversation

import com.apollo.mobile.session.reconnect.ReconnectScheduler
import com.apollo.mobile.transport.DeviceCredential
import com.apollo.mobile.transport.DeviceSocketFactory
import java.util.concurrent.atomic.AtomicLong

/**
 * Dueño único de la sesión de conversación.
 *
 * El mismo patrón que [com.apollo.mobile.session.MobileSessionOwner]: una sola
 * instancia viva, los callbacks de un socket viejo no pueden tocar una sesión
 * nueva, y la Activity sólo observa. Existe porque el servicio en segundo plano
 * y la pantalla compiten por el mismo socket si cada una puede crearlo.
 */
class ConversationOwner(
    private val workerHostPort: () -> String,
    private val isDebugBuild: Boolean,
    private val socketFactory: DeviceSocketFactory,
    private val reconnectScheduler: ReconnectScheduler,
    private val history: ConversationHistory,
    private val nowMillisecondsPort: () -> Long = { System.currentTimeMillis() }
) {

    private val turnSequence = AtomicLong(0)

    interface Observer {
        fun onStateChanged(state: ConversationState) = Unit
        fun onTurnsChanged(turns: List<ConversationTurn>) = Unit
        fun onTurnError(notice: TurnErrorNotice) = Unit
        fun onAudioStarted(format: String?, sampleRate: Int?, channels: Int?) = Unit
        fun onAudioChunk(payload: ByteArray) = Unit
        fun onAudioEnded(aborted: Boolean) = Unit
    }

    private var currentSession: ConversationSession? = null
    /** El host con el que se abrió la sesión actual; `null` si nunca. */
    private var hostOfCurrentSession: String? = null

    var stateListener: ((ConversationState) -> Unit)? = null
    var turnListener: ((List<ConversationTurn>) -> Unit)? = null
    var noticeListener: ((String) -> Unit)? = null
    private val observers = linkedSetOf<Observer>()

    val state: ConversationState
        get() = currentSession?.state ?: ConversationState.DISCONNECTED

    fun currentTurns(): List<ConversationTurn> = history.snapshot()

    fun addObserver(observer: Observer) {
        synchronized(observers) { observers.add(observer) }
    }

    fun removeObserver(observer: Observer) {
        synchronized(observers) { observers.remove(observer) }
    }

    private fun publishState(nextState: ConversationState) {
        stateListener?.invoke(nextState)
        synchronized(observers) { observers.toList() }.forEach { it.onStateChanged(nextState) }
    }

    private fun publishHistory() {
        val snapshot = history.snapshot()
        turnListener?.invoke(snapshot)
        synchronized(observers) { observers.toList() }.forEach { it.onTurnsChanged(snapshot) }
    }

    fun start(deviceId: String, credential: DeviceCredential) {
        val workerHost = workerHostPort()
        // Si el host cambió, la sesión vieja apunta a otra direccion: hay que
        // cerrarla. El historial sobrevive: es memoria de la app, no del host.
        if (hostOfCurrentSession !== null && hostOfCurrentSession != workerHost) {
            stop()
        }
        if (currentSession !== null) {
            // El mismo host: sólo se cambia la credencial/identidad. Reuso el
            // socket abierto si esta sano; si no, `start` de la sesion lo reusa.
            if (this.state !== ConversationState.DISCONNECTED &&
                this.state !== ConversationState.DENIED
            ) {
                return
            }
            stop()
        }
        hostOfCurrentSession = workerHost
        val session = ConversationSession(
            workerHost = workerHost,
            isDebugBuild = isDebugBuild,
            socketFactory = socketFactory,
            reconnectScheduler = reconnectScheduler
        )
        session.stateListener = { nextState ->
            publishState(nextState)
            session.rejectionReason?.let { noticeListener?.invoke(it) }
        }
        session.audioChunkListener = { payload ->
            synchronized(observers) { observers.toList() }.forEach { it.onAudioChunk(payload) }
        }
        session.inboundListener = { inbound ->
            when (inbound.type) {
                ConversationContract.INBOUND_UI_STATE -> {
                    // FASE 3.20: el Worker envia la respuesta del turno en el
                    // CAMPO `caption` de un frame `ui_state`, no en un frame
                    // `caption`. Sin esta rama la respuesta llegaba por el
                    // socket y se perdia: el turno quedaba en "enviado".
                    val captionText = inbound.caption
                    if (captionText != null && !isTransientCaption(captionText)) {
                        history.add(
                            ConversationTurn(
                                turnId = inbound.turnId ?: nextLocalTurnId(),
                                role = ConversationTurn.TurnRole.APOLLO,
                                text = captionText,
                                atMilliseconds = nowMillisecondsPort(),
                                state = ConversationTurn.TurnState.ANSWERED
                            )
                        )
                        markLastPendingAnswered()
                        publishHistory()
                    }
                }
                ConversationContract.INBOUND_CAPTION -> {
                    val captionText = inbound.caption
                    if (captionText != null) {
                        history.add(
                            ConversationTurn(
                                turnId = inbound.turnId ?: nextLocalTurnId(),
                                role = ConversationTurn.TurnRole.APOLLO,
                                text = captionText,
                                atMilliseconds = nowMillisecondsPort(),
                                state = ConversationTurn.TurnState.ANSWERED
                            )
                        )
                        markLastPendingAnswered()
                        publishHistory()
                    }
                }
                ConversationContract.INBOUND_TTS_END -> {
                    synchronized(observers) { observers.toList() }.forEach { it.onAudioEnded(false) }
                    markLastPendingAnswered()
                    publishHistory()
                }
                ConversationContract.INBOUND_TTS_ABORTED -> {
                    synchronized(observers) { observers.toList() }.forEach { it.onAudioEnded(true) }
                    markLastPendingAnswered(ConversationTurn.TurnState.FAILED)
                    publishHistory()
                }
                ConversationContract.INBOUND_TTS_START -> {
                    synchronized(observers) { observers.toList() }.forEach {
                        it.onAudioStarted(inbound.audioFormat, inbound.sampleRate, inbound.channels)
                    }
                }
                ConversationContract.INBOUND_CONFIRM_REQUEST -> {
                    noticeListener?.invoke(
                        "Apollo pide confirmacion: ${inbound.confirmSummary ?: "sin detalle"}"
                    )
                }
                ConversationContract.INBOUND_ERROR -> {
                    val notice = TurnError.describe(
                        inbound.errorCode,
                        inbound.errorMessage,
                        inbound.retryAfterMs,
                    )
                    // Un turno todavía en curso puede entregar su respuesta
                    // original; no se marca fallido antes de tiempo.
                    if (notice.category != TurnErrorNotice.Category.TURN_IN_PROGRESS) {
                        markLastPendingAnswered(ConversationTurn.TurnState.FAILED)
                    }
                    synchronized(observers) { observers.toList() }.forEach { it.onTurnError(notice) }
                    noticeListener?.invoke(notice.text)
                    publishHistory()
                }
            }
        }
        currentSession = session
        session.start(deviceId, credential)
    }

    /** FASE 2.4: motivo del rechazo vigente (sesión de cuenta revocada, etc.). */
    val rejectionReason: String?
        get() = currentSession?.rejectionReason

    fun stop() {
        currentSession?.stop()
        currentSession = null
    }

    fun send(text: String, clientTurnId: String? = null): String? {
        // A persisted token is not enough to send: the existing Apollo
        // conversation socket must have completed its authenticated hello.
        if (state != ConversationState.ONLINE) return null
        val session = currentSession ?: return null
        // Un reintento de transporte del mismo turno debe conservar el mismo
        // client_turn_id para que el servidor detecte el duplicado por ID y no
        // por comparación de texto. Un mensaje nuevo del usuario recibe otro ID.
        val turnId = clientTurnId ?: nextLocalTurnId()
        val wasSent = session.sendText(text, clientTurnId = turnId)
        if (!wasSent) return null
        history.add(
            ConversationTurn(
                turnId = turnId,
                role = ConversationTurn.TurnRole.USER,
                text = text.trim().take(ConversationContract.TEXT_INPUT_MAX_LENGTH),
                atMilliseconds = nowMillisecondsPort(),
                state = ConversationTurn.TurnState.SENT
            )
        )
        publishHistory()
        return turnId
    }

    fun abort() {
        currentSession?.sendAbort()
    }

    fun answerConfirmation(approved: Boolean) {
        currentSession?.sendConfirm(approved)
    }

    private fun markLastPendingAnswered(
        state: ConversationTurn.TurnState = ConversationTurn.TurnState.ANSWERED
    ) {
        val pending = history.snapshot()
            .lastOrNull { it.role == ConversationTurn.TurnRole.USER && it.state == ConversationTurn.TurnState.SENT }
            ?: return
        history.markAnswered(pending.turnId, state)
    }

    /**
     * Dos mensajes distintos no pueden compartir ID: el reloj solo no alcanza
     * (dos envíos en el mismo milisegundo). El contador hace único cada turno
     * local sin cambiar el prefijo `turn-` que ya usan los clientes.
     */
    private fun nextLocalTurnId(): String =
        "turn-${nowMillisecondsPort()}-${turnSequence.incrementAndGet()}"
}
