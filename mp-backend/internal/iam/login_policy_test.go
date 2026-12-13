package iam

import (
	"errors"
	"net/netip"
	"testing"
	"time"
)

func TestLoginIPStagesCountOnlyConsecutiveFailures(t *testing.T) {
	var s LoginIPState
	now := time.Unix(100, 0)
	for _, step := range []struct {
		stage, limit int
		wait         time.Duration
	}{{0, 100, time.Hour}, {1, 5, 24 * time.Hour}, {2, 5, 0}} {
		for i := 1; i < step.limit; i++ {
			s = s.Failed(now, DefaultLoginLimits())
			now = now.Add(24 * time.Hour)
			if s.Blocked(now) || s.Stage != step.stage || s.Failures != i {
				t.Fatalf("failure %d in stage %d: %+v", i, step.stage, s)
			}
		}
		s = s.Succeeded()
		if s.Failures != 0 || s.Stage != step.stage {
			t.Fatal("success erased an earlier ban or kept the streak", s)
		}
		for range step.limit {
			s = s.Failed(now, DefaultLoginLimits())
		}
		if !s.Blocked(now) || s.Stage != step.stage+1 || s.Failures != 0 {
			t.Fatal("threshold", s)
		}
		if got := s.Failed(now.Add(time.Second), DefaultLoginLimits()); got != s {
			t.Fatal("blocked attempts extended the ban", s, got)
		}
		if step.wait > 0 {
			end := now.Add(step.wait)
			if !s.Until.Equal(end) || !s.Blocked(end.Add(-time.Nanosecond)) || s.Blocked(end) {
				t.Fatal("wrong ban deadline", s)
			}
			now = end
		}
	}
	if !s.Blocked(now.AddDate(100, 0, 0)) {
		t.Fatal("permanent ban expired")
	}
}

func TestLoginNameGetsTenMinuteCooldownEveryTenFailures(t *testing.T) {
	var s LoginNameState
	now := time.Unix(100, 0)
	for range 2 {
		for i := 1; i <= 9; i++ {
			s = s.Failed(now, DefaultLoginLimits())
			now = now.Add(24 * time.Hour)
			if s.Blocked(now) {
				t.Fatal("early cooldown", s)
			}
		}
		s = s.Succeeded()
		if s.Failures != 0 {
			t.Fatal(s)
		}
		for range 10 {
			s = s.Failed(now, DefaultLoginLimits())
		}
		before := now.Add(10*time.Minute - time.Nanosecond)
		if !s.Blocked(before) || s.Failed(before, DefaultLoginLimits()) != s || s.Blocked(now.Add(10*time.Minute)) {
			t.Fatal("wrong cooldown", s)
		}
		now = now.Add(10 * time.Minute)
	}
}
func TestLoginAddressCanonicalIP(t *testing.T) {
	for _, tc := range []struct{ input, want string }{{"::ffff:192.0.2.1", "192.0.2.1"}, {"2001:0db8::1", "2001:db8::1"}, {"fe80::1%eth0", ""}, {"", ""}} {
		addr, _ := netip.ParseAddr(tc.input)
		got, ok := LoginAddress(addr)
		if ok != (tc.want != "") || ok && got.String() != tc.want {
			t.Error(tc, got, ok)
		}
	}
}

func TestLoginFeedbackCombinesActiveLimits(t *testing.T) {
	now := time.Unix(100, 0)
	limits := DefaultLoginLimits()
	for _, tc := range []struct {
		ip   LoginIPState
		name *LoginNameState
		want LoginRejection
	}{
		{LoginIPState{Failures: 94}, &LoginNameState{Failures: 4}, LoginRejection{}},
		{LoginIPState{Failures: 95}, nil, LoginRejection{RemainingAttempts: 5}},
		{LoginIPState{Failures: 99}, &LoginNameState{Failures: 5}, LoginRejection{RemainingAttempts: 1}},
		{LoginIPState{Failures: 1}, &LoginNameState{Failures: 5}, LoginRejection{RemainingAttempts: 5}},
		{LoginIPState{Stage: 1, Failures: 1}, &LoginNameState{Failures: 7}, LoginRejection{RemainingAttempts: 3}},
		{LoginIPState{Stage: 2, Failures: 1}, nil, LoginRejection{RemainingAttempts: 4}},
		{LoginIPState{}, &LoginNameState{Until: now.Add(time.Nanosecond)}, LoginRejection{RetryAfterSeconds: 1}},
		{LoginIPState{Stage: 1, Until: now.Add(time.Hour)}, &LoginNameState{Until: now.Add(time.Minute)}, LoginRejection{RetryAfterSeconds: 3600}},
		{LoginIPState{Stage: 2, Until: now.Add(time.Second + time.Nanosecond)}, nil, LoginRejection{RetryAfterSeconds: 2}},
		{LoginIPState{Stage: 3}, &LoginNameState{Until: now.Add(time.Minute)}, LoginRejection{RequiresManualReset: true}},
	} {
		err := limits.Rejection(now, tc.ip, tc.name)
		var detail *LoginRejection
		if tc.want == (LoginRejection{}) {
			if err != ErrInvalidCredential {
				t.Fatalf("unexpected details: %v", err)
			}
			continue
		}
		if !errors.As(err, &detail) || *detail != tc.want {
			t.Fatalf("wanted %+v, got %+v", tc.want, detail)
		}
		if errors.Is(err, ErrInvalidCredential) != (tc.want.RemainingAttempts > 0) || errors.Is(err, ErrLoginThrottled) != (tc.want.RemainingAttempts == 0) {
			t.Fatal(err)
		}
	}
}
