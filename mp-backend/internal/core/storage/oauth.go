package storage

import (
	"context"
	"crypto/rand"
	"maps"
	"slices"
	"sync"
	"time"

	"golang.org/x/oauth2"
)

// OAuthProvider adds browser authorization to an existing storage adapter.
// Credentials obtained here must never be accepted as manual setup options.
type OAuthProvider interface {
	OAuthReady() bool
	OAuthURL(redirect, state, verifier string) (string, error)
	ExchangeOAuth(ctx context.Context, redirect, code, verifier string) (Config, error)
	PrepareOAuth(ctx context.Context, draft Config, folder string, existing *Config) (Config, error)
}

type OAuthFlows struct {
	origin    string
	providers map[string]OAuthProvider
	lookup    func(context.Context, string) (Connection, error)
	mu        sync.Mutex
	pending   map[string]authorization
}

type authorization struct {
	session                  [32]byte
	expires                  time.Time
	stage                    string
	kind, name, connectionID string
	verifier, code, result   string
	credentials              Config
}

type OAuthReturn struct {
	Type         string `json:"type"`
	Name         string `json:"name"`
	ConnectionID string `json:"connectionId,omitempty"`
	Result       string `json:"result"`
	DraftID      string `json:"draftId,omitempty"`
}

func NewOAuthFlows(origin string, adapters *Adapters, lookup func(context.Context, string) (Connection, error)) *OAuthFlows {
	f := &OAuthFlows{origin: origin, providers: make(map[string]OAuthProvider), lookup: lookup, pending: make(map[string]authorization)}
	for kind, adapter := range adapters.byType {
		if p, ok := adapter.(OAuthProvider); ok {
			f.providers[kind] = p
		}
	}
	return f
}
func (f *OAuthFlows) Available() []string {
	kinds := []string{}
	for kind, p := range f.providers {
		if f.origin != "" && p.OAuthReady() {
			kinds = append(kinds, kind)
		}
	}
	slices.Sort(kinds)
	return kinds
}

func (f *OAuthFlows) redirect(kind string) string {
	return f.origin + "/api/web/admin/storage/oauth/" + kind + "/callback"
}

// Each step has its own single-purpose reference. The callback consumes
// state before any provider request. The returned fragment cannot browse or
// save a connection. Unfinished setups never survive a process restart.
func (f *OAuthFlows) store(stage string, a authorization) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	for id, pending := range f.pending {
		if !pending.expires.After(now) {
			delete(f.pending, id)
		}
	}
	if len(f.pending) >= 512 {
		return "", ErrUnavailable
	}
	id := rand.Text()
	a.stage = stage
	a.expires = now.Add(10 * time.Minute)
	if stage == "return" {
		a.expires = now.Add(time.Minute)
	}
	f.pending[id] = a
	return id, nil
}

func (f *OAuthFlows) find(session [32]byte, stage, id string, consume bool) (authorization, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	a, ok := f.pending[id]
	if !ok || a.session != session || a.stage != stage || !a.expires.After(time.Now()) {
		return authorization{}, ErrInvalid
	}
	if consume {
		delete(f.pending, id)
	}
	return a, nil
}

func (f *OAuthFlows) Start(session [32]byte, kind, name, connectionID string) (string, error) {
	provider := f.providers[kind]
	if f.origin == "" || provider == nil || !provider.OAuthReady() {
		return "", ErrUnavailable
	}
	a := authorization{session: session, kind: kind, name: name, connectionID: connectionID, verifier: oauth2.GenerateVerifier()}
	state, err := f.store("state", a)
	if err != nil {
		return "", err
	}
	return provider.OAuthURL(f.redirect(kind), state, a.verifier)
}

// Return performs no external operation. Defer the code exchange to a
// same-origin POST with the current session, CSRF token and update grant.
func (f *OAuthFlows) Return(session [32]byte, kind, state, code, providerError string) string {
	a, err := f.find(session, "state", state, true)
	if err != nil || a.kind != kind {
		return "failed"
	}
	switch {
	case providerError == "access_denied" && code == "":
		a.result = "cancelled"
	case providerError != "" || code == "" || len(code) > 4096:
		a.result = "failed"
	default:
		a.code = code
	}
	id, err := f.store("return", a)
	if err != nil {
		return "failed"
	}
	return id
}

func (f *OAuthFlows) Resume(ctx context.Context, session [32]byte, id string) (OAuthReturn, error) {
	a, err := f.find(session, "return", id, true)
	if err != nil {
		return OAuthReturn{}, err
	}
	out := OAuthReturn{Type: a.kind, Name: a.name, ConnectionID: a.connectionID, Result: a.result}
	if a.result != "" {
		return out, nil
	}
	provider := f.providers[a.kind]
	c, err := provider.ExchangeOAuth(ctx, f.redirect(a.kind), a.code, a.verifier)
	if err != nil || !c.OAuth || c.Type != a.kind {
		out.Result = "failed"
		return out, nil
	}
	a.credentials = c
	a.code, a.verifier = "", ""
	out.Result = "ready"
	out.DraftID, err = f.store("draft", a)
	return out, err
}

func (f *OAuthFlows) Draft(session [32]byte, id string) (Config, error) {
	a, err := f.find(session, "draft", id, false)
	if err != nil || a.connectionID != "" {
		return Config{}, ErrInvalid
	}
	c := a.credentials
	c.Options = maps.Clone(c.Options)
	return c, nil
}

func (f *OAuthFlows) Cancel(session [32]byte, id string) error {
	_, err := f.find(session, "draft", id, true)
	return err
}

func (f *OAuthFlows) Save(ctx context.Context, session [32]byte, id, name, folder string, authorized func(func(Administration) error) error) error {
	a, err := f.find(session, "draft", id, true)
	if err != nil {
		return err
	}
	var existing *Config
	if a.connectionID != "" {
		if f.lookup == nil || name != "" || folder != "" {
			return ErrInvalid
		}
		current, err := f.lookup(ctx, a.connectionID)
		if err != nil {
			return err
		}
		if current.Type != a.kind || !current.OAuth {
			return ErrConflict
		}
		existing = &current.Config
	}
	prepared, err := f.providers[a.kind].PrepareOAuth(ctx, a.credentials, folder, existing)
	if err != nil {
		return err
	}
	return authorized(func(admin Administration) error {
		if a.connectionID != "" {
			return admin.RotateConnection(ctx, a.connectionID, prepared)
		}
		_, err := admin.CreateConnection(ctx, name, prepared)
		return err
	})
}
