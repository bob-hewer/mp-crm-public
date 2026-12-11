package iam

import (
	"context"
	"errors"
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
	if _, err := HashPassword("short"); err == nil {
		t.Fatal("short password accepted")
	}
	pw := strings.Repeat("Ш", 14) + " "
	first, err := HashPassword(pw)
	if err != nil {
		t.Fatal(err)
	}
	second, _ := HashPassword(pw)
	if first == second || !verifyPassword(pw, first) || verifyPassword(strings.TrimSpace(pw), first) {
		t.Fatal("incorrect verifier behavior")
	}
	if verifyPassword(pw, "$argon2id$v=19$m=4294967295,t=2,p=1$abcd$bad") {
		t.Fatal("accepted invalid costs")
	}
}
func TestLoginChallengeCanIssueOnlyOneSession(t *testing.T) {
	var count atomic.Int32
	pw := "a password with length"
	hash, _ := HashPassword(pw)
	s := NewPasswordLogin(func(context.Context, string) (string, string, error) { return "human", hash, nil }, func(context.Context, string, string, string) (Grant, error) {
		count.Add(1)
		return Grant{Token: "session", CSRFToken: "csrf"}, nil
	})
	now := time.Now()
	s.now = func() time.Time { return now }
	g, err := s.PrepareLogin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	csrf, err := s.ChallengeCSRF(t.Context(), g.Token)
	if err != nil || csrf != g.CSRFToken {
		t.Fatal("challenge", err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { _, err := s.Login(t.Context(), g.Token, "first.user", pw); results <- err }()
	}
	e1, e2 := <-results, <-results
	if count.Load() != 1 || !((e1 == nil && errors.Is(e2, ErrInvalidCredential)) || (e2 == nil && errors.Is(e1, ErrInvalidCredential))) {
		t.Fatal(count.Load(), e1, e2)
	}
	g, _ = s.PrepareLogin(t.Context())
	now = now.Add(20 * time.Minute)
	if _, err = s.ChallengeCSRF(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("accepted expired challenge")
	}
	g, _ = s.PrepareLogin(t.Context())
	if _, err = s.Login(t.Context(), g.Token, "first.user", "wrong"); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal(err)
	}
	if _, err = s.Login(t.Context(), g.Token, "first.user", pw); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("replayed failed challenge")
	}
}
