package iam

import (
	"errors"
	"net/netip"
	"time"
)

var (
	ErrLoginThrottled      = errors.New("login temporarily or permanently restricted")
	ErrLoginResetForbidden = errors.New("administrator required to reset login restrictions")
)

// LoginLimits contains positive thresholds configured once at daemon startup.
type LoginLimits struct{ Name, IPInitial, IPAfterHour, IPAfterDay int }

func DefaultLoginLimits() LoginLimits {
	return LoginLimits{Name: 10, IPInitial: 100, IPAfterHour: 5, IPAfterDay: 5}
}

// LoginAddress identifies a single host. Normalize mapped IPv4 so either
// spelling addresses the same counter and the same administrative reset.
func LoginAddress(ip netip.Addr) (netip.Addr, bool) {
	if !ip.IsValid() || ip.Zone() != "" {
		return netip.Addr{}, false
	}
	return ip.Unmap(), true
}

// Stage counts the IP bans already imposed. Expiry permits another attempt
// while retaining the stage. Only a manual reset returns an address to stage 0.
type LoginIPState struct {
	Stage, Failures int
	Until           time.Time
}

func (s LoginIPState) permanent() bool            { return s.Stage >= 3 }
func (s LoginIPState) Blocked(now time.Time) bool { return s.permanent() || now.Before(s.Until) }

func (s LoginIPState) limit(limits LoginLimits) int {
	switch s.Stage {
	case 1:
		return limits.IPAfterHour
	case 2:
		return limits.IPAfterDay
	default:
		return limits.IPInitial
	}
}

func (s LoginIPState) Failed(now time.Time, limits LoginLimits) LoginIPState {
	if s.Blocked(now) {
		return s
	}
	s.Until = time.Time{}
	s.Failures++
	if s.Failures < s.limit(limits) {
		return s
	}
	s.Failures = 0
	s.Stage++
	switch s.Stage {
	case 1:
		s.Until = now.Add(time.Hour)
	case 2:
		s.Until = now.Add(24 * time.Hour)
	}
	return s
}

// Succeeded is called after an admitted, verified login.
func (s LoginIPState) Succeeded() LoginIPState { return LoginIPState{Stage: s.Stage} }

type LoginNameState struct {
	Failures int
	Until    time.Time
}

func (s LoginNameState) Blocked(now time.Time) bool { return now.Before(s.Until) }
func (s LoginNameState) Failed(now time.Time, limits LoginLimits) LoginNameState {
	if s.Blocked(now) {
		return s
	}
	s.Until = time.Time{}
	s.Failures++
	if s.Failures >= limits.Name {
		return LoginNameState{Until: now.Add(10 * time.Minute)}
	}
	return s
}
func (s LoginNameState) Succeeded() LoginNameState { return LoginNameState{} }

// LoginRejection carries only the next actionable limit. It does not identify
// the account, the client address or which counter was responsible.
type LoginRejection struct {
	RemainingAttempts   int
	RetryAfterSeconds   int
	RequiresManualReset bool
}

func (r *LoginRejection) Error() string { return r.Unwrap().Error() }
func (r *LoginRejection) Unwrap() error {
	if r.RequiresManualReset || r.RetryAfterSeconds > 0 {
		return ErrLoginThrottled
	}
	return ErrInvalidCredential
}

// Rejection uses the same database clock and states as admission. Call it for
// a known block or after counting a failed verification. A challenge or an
// invalid login name has no applicable name counter.
func (limits LoginLimits) Rejection(now time.Time, ip LoginIPState, name *LoginNameState) error {
	if ip.permanent() {
		return &LoginRejection{RequiresManualReset: true}
	}
	until := ip.Until
	if name != nil && name.Until.After(until) {
		until = name.Until
	}
	if wait := until.Sub(now); wait > 0 {
		return &LoginRejection{RetryAfterSeconds: int(1 + (wait-1)/time.Second)}
	}
	remaining := ip.limit(limits) - ip.Failures
	if name != nil {
		remaining = min(remaining, limits.Name-name.Failures)
	}
	if remaining > 0 && remaining <= 5 {
		return &LoginRejection{RemainingAttempts: remaining}
	}
	return ErrInvalidCredential
}
