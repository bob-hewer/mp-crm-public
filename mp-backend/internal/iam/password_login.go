package iam

import (
	"context"
	"errors"
	"sync"
	"time"
)

type loginChallenge struct {
	csrf    string
	expires time.Time
}

// PasswordLoginService owns anonymous challenges for a single daemon.
// A restart invalidates pending challenges and leaves durable sessions intact.
type PasswordLoginService struct {
	credentials func(context.Context, string) (string, string, error)
	issue       func(context.Context, string, string, string) (Grant, error)
	mu          sync.Mutex
	challenges  map[string]loginChallenge
	now         func() time.Time
}

func NewPasswordLogin(credentials func(context.Context, string) (string, string, error), issue func(context.Context, string, string, string) (Grant, error)) *PasswordLoginService {
	return &PasswordLoginService{credentials: credentials, issue: issue, challenges: map[string]loginChallenge{}, now: time.Now}
}
func (s *PasswordLoginService) PrepareLogin(ctx context.Context) (Grant, error) {
	if err := ctx.Err(); err != nil {
		return Grant{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if len(s.challenges) >= 4096 {
		for k, c := range s.challenges {
			if !now.Before(c.expires) {
				delete(s.challenges, k)
			}
		}
		if len(s.challenges) >= 4096 {
			return Grant{}, errors.New("login challenge capacity reached")
		}
	}
	g := Grant{Token: newSecret(), CSRFToken: newSecret()}
	key, _ := digest(g.Token)
	s.challenges[key] = loginChallenge{g.CSRFToken, now.Add(5 * time.Minute)}
	return g, nil
}
func (s *PasswordLoginService) challenge(token string, consume bool) (string, error) {
	if !validToken(token) {
		return "", ErrInvalidCredential
	}
	key, _ := digest(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.challenges[key]
	if !ok || !s.now().Before(c.expires) {
		delete(s.challenges, key)
		return "", ErrInvalidCredential
	}
	if consume {
		delete(s.challenges, key)
	}
	return c.csrf, nil
}
func (s *PasswordLoginService) ChallengeCSRF(ctx context.Context, token string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return s.challenge(token, false)
}
func (s *PasswordLoginService) Login(ctx context.Context, token, login, password string) (Grant, error) {
	if _, err := s.challenge(token, true); err != nil {
		return Grant{}, err
	}
	name, err := NormalizeLogin(login)
	if err != nil || !usablePassword(password, 1) {
		return Grant{}, ErrInvalidCredential
	}
	subject, hash, err := s.credentials(ctx, name)
	if errors.Is(err, ErrInvalidCredential) {
		// Match the work of checking a real account without exposing existence.
		computePassword(password, make([]byte, 16))
		return Grant{}, ErrInvalidCredential
	}
	if err != nil {
		return Grant{}, err
	}
	if subject == "" || subject == SystemUserID || !verifyPassword(password, hash) {
		return Grant{}, ErrInvalidCredential
	}
	if err = ctx.Err(); err != nil {
		return Grant{}, err
	}
	return s.issue(ctx, subject, "", "")
}
