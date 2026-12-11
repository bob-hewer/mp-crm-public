package iam

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"time"
)

type SessionRecord struct {
	Digest, SubjectID, CSRFToken     string
	CreatedAt, LastSeenAt, ExpiresAt time.Time
	IP, UserAgent                    string
	Lifetime                         time.Duration
	Sliding                          bool
}

// Create and Revoke must commit before returning success. Touch must never
// revive an expired or revoked session and must preserve a fixed expiry.
type SessionRepository interface {
	Create(context.Context, SessionRecord) error
	Find(context.Context, string) (SessionRecord, error)
	Active(context.Context, func(SessionRecord) error) error
	Revoke(context.Context, string) error
	Touch(ctx context.Context, digest string, seen, expires time.Time) error
}

type SessionCache interface {
	Get(context.Context, string) (SessionRecord, error)
	Put(context.Context, SessionRecord) error
	Delete(context.Context, string) error
}

const (
	cacheTimeout       = 300 * time.Millisecond
	repoTimeout        = 3 * time.Second
	checkpointInterval = time.Minute
)

type SessionManager struct {
	repo     SessionRepository
	cache    SessionCache
	lifetime time.Duration
	sliding  bool
	now      func() time.Time

	locks     [64]sync.Mutex
	indexMu   sync.Mutex
	index     map[string]verification
	nextSweep time.Time
}

// A cache hit is usable only if the corresponding identity, CSRF token and
// policy were verified from SQL in this process. Logout removes this proof
// even when the outcome of the SQL commit or Redis deletion is uncertain.
type verification struct {
	identity                [32]byte
	expires, nextCheckpoint time.Time
	lifetime                time.Duration
	sliding                 bool
}

func verified(r SessionRecord) verification {
	return verification{
		identity: sha256.Sum256([]byte(r.SubjectID + "\x00" + r.CSRFToken)),
		expires:  r.ExpiresAt, nextCheckpoint: r.LastSeenAt.Add(checkpointInterval),
		lifetime: r.Lifetime, sliding: r.Sliding,
	}
}

func (v verification) matches(r SessionRecord, digest string) bool {
	w := verified(r)
	return r.Digest == digest && v.identity == w.identity && v.expires.Equal(w.expires) && v.lifetime == w.lifetime && v.sliding == w.sliding
}

func NewSessionManager(repo SessionRepository, cache SessionCache, lifetime time.Duration, sliding bool) *SessionManager {
	return &SessionManager{repo: repo, cache: cache, lifetime: lifetime, sliding: sliding, now: time.Now, index: make(map[string]verification)}
}

func (m *SessionManager) proof(d string, now time.Time) (verification, bool) {
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	m.sweep(now)
	p, ok := m.index[d]
	return p, ok
}

// The caller holds indexMu.
func (m *SessionManager) sweep(now time.Time) {
	// Sweep all digests, including those whose clients never come back.
	if !now.Before(m.nextSweep) {
		for k, p := range m.index {
			if !now.Before(p.expires) {
				delete(m.index, k)
			}
		}
		m.nextSweep = now.Add(time.Minute)
	}
}

func (m *SessionManager) remember(d string, p verification) {
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	m.sweep(m.now())
	m.index[d] = p
}
func (m *SessionManager) forget(d string) {
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	delete(m.index, d)
}

func digest(token string) (string, byte) {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:]), h[0]
}

func newSecret() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func validToken(token string) bool {
	if len(token) != base64.RawURLEncoding.EncodedLen(32) {
		return false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(token)
	return err == nil && len(raw) == 32
}

func (m *SessionManager) put(ctx context.Context, r SessionRecord) error {
	if m.cache == nil {
		return errors.New("session cache unavailable")
	}
	ctx, cancel := context.WithTimeout(ctx, cacheTimeout)
	defer cancel()
	return m.cache.Put(ctx, r)
}

func validateRecord(r SessionRecord, digest string, now time.Time) error {
	if r.Digest != digest || strings.TrimSpace(r.SubjectID) == "" || strings.ContainsRune(r.SubjectID, '\x00') || !validToken(r.CSRFToken) ||
		r.Lifetime <= 0 || r.CreatedAt.IsZero() || r.LastSeenAt.Before(r.CreatedAt) || !r.ExpiresAt.After(r.LastSeenAt) {
		return errors.New("invalid session record")
	}
	if !now.Before(r.ExpiresAt) {
		return ErrInvalidCredential
	}
	return nil
}

// Warm rebuilds this daemon's cache from committed records before it starts
// serving requests. Warming never records activity or grants more time.
func (m *SessionManager) Warm(ctx context.Context) error {
	if m.repo == nil || m.cache == nil {
		return errors.New("session storage unavailable")
	}
	return m.repo.Active(ctx, func(r SessionRecord) error {
		now := m.now()
		if !r.ExpiresAt.After(now) {
			return nil
		}
		b, err := hex.DecodeString(r.Digest)
		if err != nil || len(b) != sha256.Size || r.Digest != hex.EncodeToString(b) {
			return errors.New("invalid session digest")
		}
		if err := validateRecord(r, r.Digest, now); err != nil {
			return err
		}
		if err := m.put(ctx, r); err != nil {
			return err
		}
		m.remember(r.Digest, verified(r))
		return nil
	})
}

// A sliding deadline is rounded up once. Repeated requests in the same window
// can use the committed deadline without updating PostgreSQL on every hit.
func deadline(at time.Time, lifetime time.Duration, sliding bool) time.Time {
	exp := at.Add(lifetime)
	if sliding {
		minute := exp.Truncate(time.Minute)
		if !minute.Equal(exp) {
			return minute.Add(time.Minute)
		}
	}
	return exp.Truncate(time.Microsecond)
}

func (m *SessionManager) Issue(ctx context.Context, subjectID, ip, userAgent string) (Grant, error) {
	if m.repo == nil || m.lifetime <= 0 || strings.TrimSpace(subjectID) == "" || strings.ContainsRune(subjectID, '\x00') {
		return Grant{}, errors.New("cannot issue session")
	}
	g := Grant{Token: newSecret(), CSRFToken: newSecret()}
	d, _ := digest(g.Token)
	// PostgreSQL timestamptz is precise to microseconds.
	activity := m.now().UTC()
	now := activity.Truncate(time.Microsecond)
	r := SessionRecord{Digest: d, SubjectID: subjectID, CSRFToken: g.CSRFToken, CreatedAt: now, LastSeenAt: now,
		ExpiresAt: deadline(activity, m.lifetime, m.sliding), IP: ip, UserAgent: userAgent, Lifetime: m.lifetime, Sliding: m.sliding}
	db, cancel := context.WithTimeout(ctx, repoTimeout)
	err := m.repo.Create(db, r)
	cancel()
	if err != nil {
		return Grant{}, err
	}
	m.remember(d, verified(r))
	_ = m.put(ctx, r)
	return g, nil
}

func (m *SessionManager) load(ctx context.Context, d string, p verification, known bool) (SessionRecord, bool, error) {
	if known && m.cache != nil {
		c, cancel := context.WithTimeout(ctx, cacheTimeout)
		r, err := m.cache.Get(c, d)
		cancel()
		if err == nil && p.matches(r, d) && validateRecord(r, d, m.now()) == nil {
			return r, false, nil
		}
	}
	db, cancel := context.WithTimeout(ctx, repoTimeout)
	defer cancel()
	r, err := m.repo.Find(db, d)
	return r, true, err
}

func (m *SessionManager) AuthenticateSession(ctx context.Context, token string) (Session, error) {
	if !validToken(token) {
		return Session{}, ErrInvalidCredential
	}
	if m.repo == nil {
		return Session{}, errors.New("session repository unavailable")
	}
	d, b := digest(token)
	lock := &m.locks[int(b)%len(m.locks)]
	lock.Lock()
	defer lock.Unlock()
	if err := ctx.Err(); err != nil {
		return Session{}, err
	}
	p, known := m.proof(d, m.now())
	r, refill, err := m.load(ctx, d, p, known)
	activity := m.now().UTC()
	now := activity.Truncate(time.Microsecond)
	if err == nil {
		err = validateRecord(r, d, now)
	}
	if err != nil {
		if errors.Is(err, ErrInvalidCredential) {
			m.forget(d)
		}
		return Session{}, err
	}

	next := verified(r)
	if known && (!refill || p.nextCheckpoint.After(next.nextCheckpoint)) {
		next.nextCheckpoint = p.nextCheckpoint
	}
	expires := r.ExpiresAt
	if r.Sliding {
		if target := deadline(activity, r.Lifetime, true); target.After(expires) {
			expires = target
		}
	}
	renew := expires.After(r.ExpiresAt)
	if renew || !now.Before(next.nextCheckpoint) {
		db, cancel := context.WithTimeout(ctx, repoTimeout)
		err = m.repo.Touch(db, d, now, expires)
		cancel()
		if errors.Is(err, ErrInvalidCredential) || (renew && err != nil) {
			m.forget(d)
			return Session{}, err
		}
		next.nextCheckpoint = now.Add(checkpointInterval)
		if err == nil {
			r.LastSeenAt, r.ExpiresAt = now, expires
			next.expires = expires
			refill = true
		}
	}
	m.remember(d, next)
	if refill {
		_ = m.put(ctx, r)
	}
	if err := ctx.Err(); err != nil {
		return Session{}, err
	}
	if !m.now().Before(r.ExpiresAt) {
		return Session{}, ErrInvalidCredential
	}
	return Session{Principal: Principal{SubjectID: r.SubjectID}, CSRFToken: r.CSRFToken}, nil
}

func (m *SessionManager) Logout(ctx context.Context, token string) error {
	if !validToken(token) {
		return ErrInvalidCredential
	}
	if m.repo == nil {
		return errors.New("session repository unavailable")
	}
	d, b := digest(token)
	lock := &m.locks[int(b)%len(m.locks)]
	lock.Lock()
	defer lock.Unlock()
	m.forget(d)
	db, cancel := context.WithTimeout(ctx, repoTimeout)
	err := m.repo.Revoke(db, d)
	cancel()
	if err != nil {
		return err
	}
	if m.cache != nil {
		c, cancel := context.WithTimeout(ctx, cacheTimeout)
		defer cancel()
		_ = m.cache.Delete(c, d)
	}
	return nil
}
