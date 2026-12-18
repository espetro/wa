// The health method.
//
// The sidecar answers `health` from the state it already holds: the client,
// the flags the event handler sets, and the counters it keeps. It never
// waits for the network, so a health call answers even while the link is
// down, and it says why.
//
// The wire shape is the one in docs/SIDECAR.md and hub/src/health.ts. The
// hub parses it into its own health model; without this method the hub can
// only say "connected or not" and warns `sidecar_lacks_health`.

package sidecar

import "time"

// The states, in the vocabulary of hub/src/health.ts.
const (
	healthLoggedOut    = "logged_out"
	healthConnecting   = "connecting"
	healthReconnecting = "reconnecting"
	healthSyncing      = "syncing"
	healthReady        = "ready"
	healthDisconnected = "disconnected"
	healthStateError   = "error"
)

// healthError is the last failure the sidecar saw.
type healthError struct {
	Message   string `json:"message"`
	Code      string `json:"code,omitempty"`
	At        int64  `json:"at"`
	Permanent bool   `json:"permanent"`
}

// healthNow is the clock the health facts use. It is the server's clock, so
// a test can state the time.
func (s *Server) healthNow() time.Time {
	if s.cfg.Now != nil {
		return s.cfg.Now()
	}
	return time.Now()
}

// healthStateOf computes the client state from what the sidecar holds.
//
// The order matters: a device that was logged out is not "connecting",
// because nothing will fix it by waiting; a permanent failure is not
// "reconnecting", because retrying is exactly what will not help; and a
// device that is not paired at all is not "disconnected" either.
func (s *Server) healthStateOf(connected bool, paired bool) string {
	switch {
	case s.loggedOut:
		return healthLoggedOut
	case !paired:
		return healthLoggedOut
	case s.healthPermanent && !connected:
		// A permanent failure (a ban, a replaced stream, a rejected
		// client) outranks the state of the link: the link would say
		// "reconnecting", and that is a lie, because nothing will retry
		// into the same failure. It only outranks it while the link is
		// down: a link that came back up is a link that works.
		return healthStateError
	case s.reconnecting:
		return healthReconnecting
	case connected && s.healthSyncingNow():
		return healthSyncing
	case connected:
		return healthReady
	case s.healthEverConnected:
		return healthDisconnected
	default:
		return healthConnecting
	}
}

// healthSyncingNow is true while the sidecar is still catching up: offline
// events are pending, or the history sync has not reached 100%.
func (s *Server) healthSyncingNow() bool {
	if s.healthOfflinePending > 0 {
		return true
	}
	if s.healthHistoryChunks > 0 && s.healthHistoryProgress >= 0 && s.healthHistoryProgress < 100 {
		return true
	}
	return false
}

// healthSnapshot is the health object, in the wire shape the hub parses.
//
// Every key is present, so the key order does not depend on the path the
// program took: the native build and Node must agree on it.
func (s *Server) healthSnapshot() map[string]any {
	s.mu.RLock()
	defer s.mu.RUnlock()

	now := s.healthNow().Unix()
	client := s.client
	paired := client != nil && client.Store != nil && client.Store.ID != nil
	connected := client != nil && client.IsConnected()
	state := s.healthStateOf(connected, paired)

	since := s.healthSince
	if since.IsZero() {
		since = s.healthNow()
	}

	health := map[string]any{
		"state":     state,
		"connected": connected,
		"logged_in": paired && !s.loggedOut,
		"since":     since.Unix(),
		"now":       now,
	}

	if paired {
		account := map[string]any{"jid": client.Store.ID.String()}
		if client.Store.PushName != "" {
			account["push_name"] = client.Store.PushName
		}
		health["account"] = account
	}

	if !s.healthLastConnected.IsZero() {
		health["last_connected"] = s.healthLastConnected.Unix()
	}
	if !s.healthLastDisconnect.IsZero() {
		health["last_disconnect"] = s.healthLastDisconnect.Unix()
	}
	if s.healthLastError != nil {
		health["last_error"] = map[string]any{
			"message":   s.healthLastError.Message,
			"code":      s.healthLastError.Code,
			"at":        s.healthLastError.At,
			"permanent": s.healthLastError.Permanent,
		}
	}

	reconnect := map[string]any{
		"active":  s.reconnecting,
		"attempt": s.healthReconnectAttempts,
	}
	if s.healthReconnectBackoffMs > 0 {
		reconnect["backoff_ms"] = s.healthReconnectBackoffMs
	}
	if !s.healthReconnectNextAt.IsZero() {
		reconnect["next_at"] = s.healthReconnectNextAt.Unix()
	}
	health["reconnect"] = reconnect

	sync := map[string]any{
		"offline_pending": s.healthOfflinePending,
		"offline_done":    s.healthOfflineDone,
		"history_chunks":  s.healthHistoryChunks,
	}
	if s.healthHistoryChunks > 0 {
		if s.healthHistoryProgress >= 0 {
			sync["history_progress"] = s.healthHistoryProgress
		}
		if !s.healthHistoryLastAt.IsZero() {
			sync["history_last_at"] = s.healthHistoryLastAt.Unix()
		}
	}
	health["sync"] = sync

	warnings := []string{}
	if s.healthKeepAliveErrors > 0 {
		warnings = append(warnings, "keepalive_timeout")
	}
	if state == healthLoggedOut {
		warnings = append(warnings, "logged_out")
	}
	health["warnings"] = warnings

	if s.healthKeepAliveErrors > 0 {
		keepalive := map[string]any{"errors": s.healthKeepAliveErrors}
		if !s.healthKeepAliveLastOK.IsZero() {
			keepalive["last_success"] = s.healthKeepAliveLastOK.Unix()
		}
		health["keepalive"] = keepalive
	}

	return health
}

// health answers the `health` method.
//
// It is a pure read of the sidecar's own state: it never touches the
// network and never waits, so it answers while the link is down.
func (s *Server) health() map[string]any {
	s.mu.RLock()
	loggedOut := s.loggedOut
	s.mu.RUnlock()
	return map[string]any{
		"health":       s.healthSnapshot(),
		"send_allowed": s.cfg.AllowSend && !loggedOut,
	}
}

// healthSetState records that the client entered a new state.
func (s *Server) healthSetState(state string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.healthStateName == state && !s.healthSince.IsZero() {
		return
	}
	s.healthStateName = state
	s.healthSince = s.healthNow()
}

// healthSetError records the last failure.
//
// A permanent failure is remembered as such: it is the difference between a
// link that is retrying and a link that cannot work. It is cleared when the
// link comes back up, because a link that works is not a failure anymore.
func (s *Server) healthSetError(code string, message string, permanent bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.healthLastError = &healthError{
		Message:   message,
		Code:      code,
		At:        s.healthNow().Unix(),
		Permanent: permanent,
	}
	s.healthPermanent = permanent
}
