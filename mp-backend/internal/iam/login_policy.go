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

func (s LoginIPState) Blocked(now time.Time) bool { return s.Stage >= 3 || now.Before(s.Until) }
func (s LoginIPState) Failed(now time.Time, limits LoginLimits) LoginIPState {
	if s.Blocked(now) {
		return s
	}
	s.Until = time.Time{}
	s.Failures++
	limit := limits.IPInitial
	switch s.Stage {
	case 1:
		limit = limits.IPAfterHour
	case 2:
		limit = limits.IPAfterDay
	}
	if s.Failures < limit {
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
