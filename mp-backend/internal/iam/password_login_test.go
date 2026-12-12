package iam

import (
	"context"
	"errors"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPasswordAndLoginPolicy(t *testing.T) {
	for in, want := range map[string]string{" Admin@Example.COM ": "admin@example.com", " USER@XN--BCHER-KVA.Example.COM ": "user@xn--bcher-kva.example.com", "First.User": "first.user"} {
		if got, err := NormalizeLogin(in); err != nil || got != want {
			t.Fatalf("bad normalization %q, %v", got, err)
		}
	}
	for _, v := range []string{"a@@example.com", "u@example.test", "u@ab--cd.example.com", "u@xn--a.example.com", "too-short", "я@example.com"} {
		if _, err := NormalizeLogin(v); err == nil {
			t.Errorf("accepted %q", v)
		}
	}
	if _, err := HashPassword(t.Context(), "short"); err == nil {
		t.Fatal("short password accepted")
	}
	pw := strings.Repeat("Ш", 14) + " "
	first, err := HashPassword(t.Context(), pw)
	if err != nil {
		t.Fatal(err)
	}
	second, _ := HashPassword(t.Context(), pw)
	good, err := VerifyPassword(t.Context(), pw, first)
	bad, badErr := VerifyPassword(t.Context(), strings.TrimSpace(pw), first)
	if first == second || err != nil || badErr != nil || !good || bad {
		t.Fatal("incorrect verifier behavior")
	}
	if ok, err := VerifyPassword(t.Context(), pw, "$argon2id$v=19$m=4294967295,t=2,p=1$abcd$bad"); err != nil || ok {
		t.Fatal("accepted invalid costs")
	}
}
func TestLoginChallengeCanIssueOnlyOneSession(t *testing.T) {
	var count atomic.Int32
	pw := "a password with length"
	hash, _ := HashPassword(t.Context(), pw)
	ip := netip.MustParseAddr("192.0.2.1")
	s := NewPasswordLogin(&testLoginStore{subject: "human", verifier: hash}, func(_ context.Context, subject, address, _ string) (Grant, error) {
		if subject != "human" || address != ip.String() {
			t.Errorf("wrong session identity: %q, %q", subject, address)
		}
		count.Add(1)
		return Grant{Token: "session", CSRFToken: "csrf"}, nil
	})
	now := time.Now()
	s.now = func() time.Time { return now }
	g, err := s.PrepareLogin(t.Context(), ip)
	if err != nil {
		t.Fatal(err)
	}
	csrf, err := s.ChallengeCSRF(t.Context(), g.Token)
	if err != nil || csrf != g.CSRFToken {
		t.Fatal("challenge", err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { _, err := s.Login(t.Context(), ip, g.Token, "first.user", pw); results <- err }()
	}
	e1, e2 := <-results, <-results
	if count.Load() != 1 || !((e1 == nil && errors.Is(e2, ErrInvalidCredential)) || (e2 == nil && errors.Is(e1, ErrInvalidCredential))) {
		t.Fatal(count.Load(), e1, e2)
	}
	g, _ = s.PrepareLogin(t.Context(), ip)
	now = now.Add(20 * time.Minute)
	if _, err = s.ChallengeCSRF(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("accepted expired challenge")
	}
	g, _ = s.PrepareLogin(t.Context(), ip)
	if _, err = s.Login(t.Context(), ip, g.Token, "first.user", "wrong"); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal(err)
	}
	if _, err = s.Login(t.Context(), ip, g.Token, "first.user", pw); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("replayed failed challenge")
	}
}

// The IAM service only issues a session after the store commits admission and
// the outcome of the credential check.
type testLoginStore struct {
	subject, verifier string
	allowed           func(netip.Addr) error
	attempting        func(netip.Addr, string)
}

func (s *testLoginStore) LoginIPAllowed(_ context.Context, ip netip.Addr) error {
	if s.allowed != nil {
		return s.allowed(ip)
	}
	return nil
}
func (s *testLoginStore) AttemptPasswordLogin(ctx context.Context, ip netip.Addr, name string, verify func(string, string) (bool, error)) (VerifiedLogin, error) {
	id, err := s.AttemptLogin(ctx, ip, name, verify)
	return VerifiedLogin{SubjectID: id, Version: 1}, err
}
func (s *testLoginStore) AttemptLogin(_ context.Context, ip netip.Addr, name string, verify func(string, string) (bool, error)) (string, error) {
	if s.attempting != nil {
		s.attempting(ip, name)
	}
	ok, err := verify(s.subject, s.verifier)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", ErrInvalidCredential
	}
	return s.subject, nil
}
func mustChallenge(t *testing.T, s *PasswordLoginService, ip netip.Addr) Grant {
	t.Helper()
	g, err := s.PrepareLogin(t.Context(), ip)
	if err != nil {
		t.Fatalf("prepare challenge for %v: %v", ip, err)
	}
	return g
}
func TestPendingChallengesAreBoundedPerAddressAndExpire(t *testing.T) {
	a := netip.MustParseAddr("192.0.2.1")
	b := netip.MustParseAddr("192.0.2.2")
	store := &testLoginStore{}
	s := NewPasswordLogin(store, nil)
	now := time.Now()
	s.now = func() time.Time { return now }
	var first Grant
	for i := range 64 {
		g := mustChallenge(t, s, a)
		if i == 0 {
			first = g
		}
	}
	if _, err := s.PrepareLogin(t.Context(), netip.MustParseAddr("::ffff:192.0.2.1")); !errors.Is(err, ErrLoginThrottled) {
		t.Fatalf("address exceeded quota: %v", err)
	}
	mustChallenge(t, s, b)
	// A valid challenge survives a client's address change. Consuming it
	// releases the quota of the address that obtained it.
	store.attempting = func(ip netip.Addr, _ string) {
		if ip != b {
			t.Fatal("attempt counted against token issuer")
		}
	}
	if _, err := s.Login(t.Context(), b, first.Token, "unknown.user", "pw"); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal(err)
	}
	mustChallenge(t, s, a)
	now = now.Add(5 * time.Minute)
	for range 64 {
		mustChallenge(t, s, a)
	}
}
func TestChallengesDoNotAllocateForBlockedIP(t *testing.T) {
	b := netip.MustParseAddr("2001:db8::1")
	store := &testLoginStore{allowed: func(ip netip.Addr) error {
		if ip != b {
			t.Errorf("saw %s", ip)
		}
		return ErrLoginThrottled
	}}
	s := NewPasswordLogin(store, nil)
	for range 70 {
		if g, err := s.PrepareLogin(t.Context(), b); !errors.Is(err, ErrLoginThrottled) || g.Token != "" {
			t.Fatal("issued challenge", g.Token, err)
		}
	}
	store.allowed = nil
	for range 64 {
		mustChallenge(t, s, b)
	}
}
func TestMalformedAndUnknownCredentialsStillCount(t *testing.T) {
	ip := netip.MustParseAddr("203.0.113.1")
	store := &testLoginStore{}
	s := NewPasswordLogin(store, func(context.Context, string, string, string) (Grant, error) {
		t.Fatal("issued unexpected session")
		return Grant{}, nil
	})
	for _, tc := range []struct{ login, pw, want string }{
		{"?bad", "hello", ""}, {"", "hello", ""}, {"first.user", "", "first.user"}, {" First.User ", "pw", "first.user"},
	} {
		c := mustChallenge(t, s, ip)
		count := 0
		store.attempting = func(got netip.Addr, name string) {
			count++
			if got != ip || name != tc.want {
				t.Fatal(got, name)
			}
		}
		if _, err := s.Login(t.Context(), ip, c.Token, tc.login, tc.pw); !errors.Is(err, ErrInvalidCredential) || count != 1 {
			t.Fatal(tc, err, count)
		}
	}
}
func TestCancelledPasswordWorkDoesNotCountAsFailure(t *testing.T) {
	hash, err := HashPassword(t.Context(), "a password with length")
	if err != nil {
		t.Fatal(err)
	}
	// Saturate all workers and require a cancelled request to finish before
	// any slot is released. Exercise normal, unknown and registration hashes.
	for range cap(hashSlots) {
		hashSlots <- struct{}{}
	}
	defer func() {
		for range cap(hashSlots) {
			<-hashSlots
		}
	}()
	for _, tc := range []struct{ name, subject, hash string }{{"known", "human", hash}, {"unknown", "", ""}, {"registration", "", ""}} {
		t.Run(tc.name, func(t *testing.T) {
			ip := netip.MustParseAddr("192.0.2.3")
			entered := make(chan struct{})
			done := make(chan error, 1)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tc.name == "registration" {
				go func() { close(entered); _, err := HashPassword(ctx, "a password with length"); done <- err }()
			} else {
				store := &testLoginStore{subject: tc.subject, verifier: tc.hash, attempting: func(netip.Addr, string) { close(entered) }}
				s := NewPasswordLogin(store, nil)
				c := mustChallenge(t, s, ip)
				go func() { _, err := s.Login(ctx, ip, c.Token, "first.user", "a password with length"); done <- err }()
			}
			<-entered
			cancel()
			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("cancelled work returned %v", err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("wait for a password slot ignored cancellation")
			}
		})
	}
}

// Hold transactions open in the test store. The ninth overlapping attempt
// must see overload without ever competing for a database connection.
func TestLoginAttemptsLimitDatabaseConcurrency(t *testing.T) {
	ip := netip.MustParseAddr("203.0.113.8")
	var active atomic.Int32
	release := make(chan struct{})
	deferred := false
	defer func() {
		if !deferred {
			close(release)
		}
	}()
	store := &testLoginStore{attempting: func(netip.Addr, string) { active.Add(1); <-release }}
	s := NewPasswordLogin(store, nil)
	done := make(chan error, 9)
	for range 9 {
		g := mustChallenge(t, s, ip)
		go func() { _, err := s.Login(t.Context(), ip, g.Token, "first.user", ""); done <- err }()
	}
	select {
	case err := <-done:
		if !errors.Is(err, errLoginBusy) {
			t.Fatal("overload counted as password failure", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no bound on overlapping verification transactions")
	}
	if n := active.Load(); n > 4 {
		t.Fatalf("%d transactions competed for connections", n)
	}
	close(release)
	deferred = true
	for range 8 {
		<-done
	}
}

func TestGlobalChallengeCapacityAcrossAddresses(t *testing.T) {
	s := NewPasswordLogin(&testLoginStore{}, nil)
	now := time.Now()
	s.now = func() time.Time { return now }
	ip := netip.MustParseAddr("2001:db8::1")
	for range maxChallenges / maxChallengesPerIP {
		for range maxChallengesPerIP {
			mustChallenge(t, s, ip)
		}
		ip = ip.Next()
	}
	g, err := s.PrepareLogin(t.Context(), ip)
	if err == nil || g.Token != "" || errors.Is(err, ErrLoginThrottled) {
		t.Fatalf("global saturation should yield an availability error: %v", err)
	}
	now = now.Add(challengeTTL)
	mustChallenge(t, s, ip)
}
