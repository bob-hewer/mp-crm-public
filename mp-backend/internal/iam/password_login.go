package iam

import (
	"container/list"
	"context"
	"errors"
	"net/netip"
	"sync"
	"time"
)

// LoginAttemptStore serializes credential checks and their outcomes for both
// the source IP and normalized login. Unknown subjects use an empty verifier.
// A callback error aborts the attempt without recording a wrong password.
type LoginAttemptStore interface {
	LoginIPAllowed(context.Context, netip.Addr) error
	AttemptPasswordLogin(ctx context.Context, ip netip.Addr, login string, verify func(subject, hash string) (bool, error)) (VerifiedLogin, error)
}

type VerifiedLogin struct {
	SubjectID string
	Version   int64
}

type verifiedLoginKey struct{}

// LoginVersion passes the result of verification to the durable issuer.
// The proof is internal to this request and never serialized in the cookie.
func LoginVersion(ctx context.Context) (VerifiedLogin, bool) {
	v, ok := ctx.Value(verifiedLoginKey{}).(VerifiedLogin)
	return v, ok
}

type loginChallenge struct {
	key, csrf string
	expires   time.Time
	ip        netip.Addr
}

const (
	challengeTTL       = 5 * time.Minute
	maxChallenges      = 4096
	maxChallengesPerIP = 64
)

// PasswordLoginService owns anonymous challenges for a single daemon.
// A restart invalidates pending challenges and leaves durable sessions intact.
type PasswordLoginService struct {
	workers  chan struct{}
	admitted chan struct{}

	store LoginAttemptStore
	issue func(context.Context, string, string, string) (Grant, error)
	now   func() time.Time

	mu         sync.Mutex
	challenges map[string]*list.Element
	expiry     list.List // Issuance order is expiry order because the lifetime is fixed.
	pending    map[netip.Addr]int
}

func NewPasswordLogin(store LoginAttemptStore, issue func(context.Context, string, string, string) (Grant, error)) *PasswordLoginService {
	return &PasswordLoginService{
		store: store, issue: issue, now: time.Now,
		workers:    make(chan struct{}, maxPasswordWorkers),
		admitted:   make(chan struct{}, 2*maxPasswordWorkers),
		challenges: make(map[string]*list.Element), pending: make(map[netip.Addr]int),
	}
}

func (s *PasswordLoginService) PrepareLogin(ctx context.Context, ip netip.Addr) (Grant, error) {
	if err := ctx.Err(); err != nil {
		return Grant{}, err
	}
	ip, ok := LoginAddress(ip)
	if !ok {
		return Grant{}, errors.New("unavailable login source address")
	}
	// Reserve the local quota first. An already saturated source cannot use
	// challenge requests to queue unbounded admission reads in PostgreSQL.
	g, key, err := s.reserveChallenge(ip)
	if err != nil {
		return Grant{}, err
	}
	if err = s.store.LoginIPAllowed(ctx, ip); err != nil {
		s.mu.Lock()
		if e := s.challenges[key]; e != nil {
			s.remove(e)
		}
		s.mu.Unlock()
		return Grant{}, err
	}
	return g, nil
}

func (s *PasswordLoginService) reserveChallenge(ip netip.Addr) (Grant, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for {
		e := s.expiry.Front()
		if e == nil || now.Before(e.Value.(loginChallenge).expires) {
			break
		}
		s.remove(e)
	}
	if s.pending[ip] >= maxChallengesPerIP {
		return Grant{}, "", ErrLoginThrottled
	}
	if len(s.challenges) >= maxChallenges {
		return Grant{}, "", errors.New("login challenge capacity reached")
	}
	g := Grant{Token: newSecret(), CSRFToken: newSecret()}
	key, _ := digest(g.Token)
	s.challenges[key] = s.expiry.PushBack(loginChallenge{key: key, csrf: g.CSRFToken, expires: now.Add(challengeTTL), ip: ip})
	s.pending[ip]++
	return g, key, nil
}

// remove is called with mu held on both expiry and consumption, so an address
// keeps no allocation once its last outstanding challenge is gone.
func (s *PasswordLoginService) remove(e *list.Element) {
	c := s.expiry.Remove(e).(loginChallenge)
	delete(s.challenges, c.key)
	s.pending[c.ip]--
	if s.pending[c.ip] == 0 {
		delete(s.pending, c.ip)
	}
}

func (s *PasswordLoginService) challenge(token string, consume bool) (string, error) {
	if !validToken(token) {
		return "", ErrInvalidCredential
	}
	key, _ := digest(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.challenges[key]
	if e == nil {
		return "", ErrInvalidCredential
	}
	c := e.Value.(loginChallenge)
	if !s.now().Before(c.expires) {
		s.remove(e)
		return "", ErrInvalidCredential
	}
	if consume {
		s.remove(e)
	}
	return c.csrf, nil
}

func (s *PasswordLoginService) ChallengeCSRF(ctx context.Context, token string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return s.challenge(token, false)
}

func (s *PasswordLoginService) Login(ctx context.Context, ip netip.Addr, token, login, password string) (Grant, error) {
	if err := ctx.Err(); err != nil {
		return Grant{}, err
	}
	ip, ok := LoginAddress(ip)
	if !ok {
		return Grant{}, errors.New("unavailable login source address")
	}
	if _, err := s.challenge(token, true); err != nil {
		return Grant{}, err
	}
	verified, err := s.attemptLogin(ctx, ip, login, password)
	if err != nil {
		return Grant{}, err
	}
	if err = ctx.Err(); err != nil {
		return Grant{}, err
	}
	if verified.SubjectID == "" || verified.Version < 1 {
		return Grant{}, ErrInvalidCredential
	}
	return s.issue(context.WithValue(ctx, verifiedLoginKey{}, verified), verified.SubjectID, ip.String(), "")
}

var errLoginBusy = errors.New("login verification capacity reached")

// A small bounded queue absorbs normal bursts. Overload never advances
// a credential counter. Hashing and registration share the Argon2id budget.
func (s *PasswordLoginService) attemptLogin(ctx context.Context, ip netip.Addr, login, password string) (VerifiedLogin, error) {
	select {
	case s.admitted <- struct{}{}:
		defer func() { <-s.admitted }()
	default:
		return VerifiedLogin{}, errLoginBusy
	}
	t := time.NewTimer(time.Second)
	defer t.Stop()
	select {
	case s.workers <- struct{}{}:
		defer func() { <-s.workers }()
	case <-ctx.Done():
		return VerifiedLogin{}, ctx.Err()
	case <-t.C:
		return VerifiedLogin{}, errLoginBusy
	}
	if err := ctx.Err(); err != nil {
		return VerifiedLogin{}, err
	}
	// Invalid names have no account key. Their credential checks still count
	// against the IP, exactly like a syntactically valid but unknown login.
	name, _ := NormalizeLogin(login)
	return s.store.AttemptPasswordLogin(ctx, ip, name, func(id, hash string) (bool, error) {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if !usablePassword(password, 1) {
			return false, nil
		}
		if name == "" || id == "" || id == SystemUserID {
			// Match the cost of checking a real account without exposing existence.
			_, err := computePassword(ctx, password, make([]byte, 16))
			return false, err
		}
		return VerifyPassword(ctx, password, hash)
	})
}
