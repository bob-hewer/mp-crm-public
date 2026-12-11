package iam

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

var offline = errors.New("offline")

type testSessionRepo struct {
	rows                                               map[string]SessionRecord
	findErr, createErr, activeErr, touchErr, revokeErr error
	finds, touches, revokes                            int
}

func (s *testSessionRepo) Create(_ context.Context, r SessionRecord) error {
	if s.createErr != nil {
		return s.createErr
	}
	s.rows[r.Digest] = r
	return nil
}
func (s *testSessionRepo) Find(_ context.Context, d string) (SessionRecord, error) {
	s.finds++
	if s.findErr != nil {
		return SessionRecord{}, s.findErr
	}
	if r, ok := s.rows[d]; ok {
		return r, nil
	}
	return SessionRecord{}, ErrInvalidCredential
}
func (s *testSessionRepo) Active(_ context.Context, visit func(SessionRecord) error) error {
	if s.activeErr != nil {
		return s.activeErr
	}
	for _, r := range s.rows {
		if err := visit(r); err != nil {
			return err
		}
	}
	return nil
}
func (s *testSessionRepo) Revoke(_ context.Context, d string) error {
	s.revokes++
	if s.revokeErr != nil {
		return s.revokeErr
	}
	delete(s.rows, d)
	return nil
}
func (s *testSessionRepo) Touch(_ context.Context, d string, at, expires time.Time) error {
	s.touches++
	if s.touchErr != nil {
		return s.touchErr
	}
	r, ok := s.rows[d]
	if !ok {
		return ErrInvalidCredential
	}
	r.LastSeenAt = at
	r.ExpiresAt = expires
	s.rows[d] = r
	return nil
}

type testSessionCache struct {
	rows       map[string]SessionRecord
	err        error
	gets, puts int
	beforePut  func()
}

func (c *testSessionCache) Get(_ context.Context, d string) (SessionRecord, error) {
	c.gets++
	if c.err != nil {
		return SessionRecord{}, c.err
	}
	if r, ok := c.rows[d]; ok {
		return r, nil
	}
	return SessionRecord{}, ErrInvalidCredential
}
func (c *testSessionCache) Put(_ context.Context, r SessionRecord) error {
	if c.beforePut != nil {
		c.beforePut()
	}
	c.puts++
	if c.err != nil {
		return c.err
	}
	c.rows[r.Digest] = r
	return nil
}
func (c *testSessionCache) Delete(_ context.Context, d string) error {
	if c.err != nil {
		return c.err
	}
	delete(c.rows, d)
	return nil
}

type sessionFixture struct {
	*SessionManager
	db    *testSessionRepo
	cache *testSessionCache
	at    time.Time
}

func sessions(t *testing.T) *sessionFixture {
	t.Helper()
	f := &sessionFixture{db: &testSessionRepo{rows: map[string]SessionRecord{}}, cache: &testSessionCache{rows: map[string]SessionRecord{}}, at: time.Now().UTC().Truncate(time.Microsecond)}
	f.SessionManager = NewSessionManager(f.db, f.cache, time.Hour, false)
	f.now = func() time.Time { return f.at }
	return f
}
func (f *sessionFixture) issue(t *testing.T) (Grant, string) {
	t.Helper()
	g, err := f.Issue(t.Context(), "user-1", "192.0.2.1", "browser")
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256([]byte(g.Token))
	return g, hex.EncodeToString(hash[:])
}
func TestIssueStoresOnlyDigestAndCommitsBeforeCaching(t *testing.T) {
	f := sessions(t)
	f.cache.beforePut = func() {
		if len(f.db.rows) != 1 {
			t.Fatal("cache populated before SQL commit")
		}
	}
	g, d := f.issue(t)
	r := f.db.rows[d]
	if r.Digest != d || g.Token == g.CSRFToken || r.CSRFToken != g.CSRFToken || r.SubjectID != "user-1" || r.IP != "192.0.2.1" || r.UserAgent != "browser" || !r.ExpiresAt.Equal(f.at.Add(time.Hour)) || !r.LastSeenAt.Equal(f.at) || !r.CreatedAt.Equal(f.at) {
		t.Fatal("incorrect persisted session")
	}
	f.db.createErr = offline
	if g, err := f.Issue(t.Context(), "user-1", "", ""); err == nil || g != (Grant{}) || f.cache.puts != 1 {
		t.Fatal("failed commit produced a grant or cache record")
	}
}
func TestWarmAndRestoreRespectPersistedExpiry(t *testing.T) {
	f := sessions(t)
	g, _ := f.issue(t)
	clear(f.cache.rows)
	m := NewSessionManager(f.db, f.cache, 24*time.Hour, false)
	m.now = f.now
	if err := m.Warm(t.Context()); err != nil || len(f.cache.rows) != 1 {
		t.Fatal("warm", err)
	}
	f.db.findErr = offline
	if s, err := m.AuthenticateSession(t.Context(), g.Token); err != nil || s.Principal.SubjectID != "user-1" || s.CSRFToken != g.CSRFToken || f.db.finds != 0 {
		t.Fatal("warm session needed SQL", err)
	}
	f.at = f.at.Add(time.Hour)
	f.db.findErr = nil
	if _, err := m.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("extended original expiry", err)
	}
	f.at = f.at.Add(-time.Hour)
	f.cache.err = offline
	if err := m.Warm(t.Context()); err == nil {
		t.Fatal("reported success before Redis reconciliation")
	}
	f.cache.err = nil
	f.db.activeErr = offline
	if err := m.Warm(t.Context()); err == nil {
		t.Fatal("reported success without repository scan")
	}
}
func TestRestoreAndCheckpointDuringCacheOutage(t *testing.T) {
	f := sessions(t)
	f.cache.err = offline
	g, d := f.issue(t)
	originalExpiry := f.db.rows[d].ExpiresAt
	f.at = f.at.Add(10 * time.Minute)
	for range 10 {
		if _, err := f.AuthenticateSession(t.Context(), g.Token); err != nil {
			t.Fatal(err)
		}
	}
	if f.db.touches != 1 || !f.db.rows[d].LastSeenAt.Equal(f.at) {
		t.Fatal("last seen not checkpointed once", f.db.touches)
	}
	f.at = f.at.Add(10 * time.Minute)
	f.db.touchErr = offline
	for range 5 {
		if _, err := f.AuthenticateSession(t.Context(), g.Token); err != nil {
			t.Fatal(err)
		}
	}
	if f.db.touches != 2 {
		t.Fatal("repeated failed checkpoints", f.db.touches)
	}
	f.cache.err = nil
	if _, err := f.AuthenticateSession(t.Context(), g.Token); err != nil || !f.cache.rows[d].ExpiresAt.Equal(originalExpiry) {
		t.Fatal("cache not repaired from SQL", err)
	}
}
func TestUnsafeCacheEntryFallsBackToAuthority(t *testing.T) {
	for _, change := range []func(*SessionRecord){
		func(r *SessionRecord) { r.Digest = strings.Repeat("0", 64) },
		func(r *SessionRecord) { r.SubjectID = "other" },
		func(r *SessionRecord) { r.CSRFToken = "wrong" },
		func(r *SessionRecord) { r.LastSeenAt = time.Time{} },
		func(r *SessionRecord) { r.Lifetime += time.Hour },
		func(r *SessionRecord) { r.Sliding = !r.Sliding },
		func(r *SessionRecord) { r.ExpiresAt = r.ExpiresAt.Add(time.Hour) },
	} {
		f := sessions(t)
		g, d := f.issue(t)
		r := f.cache.rows[d]
		change(&r)
		f.cache.rows[d] = r
		if s, err := f.AuthenticateSession(t.Context(), g.Token); err != nil || s.Principal.SubjectID != "user-1" || s.CSRFToken != g.CSRFToken || f.db.finds != 1 {
			t.Fatal("untrusted cache data used", err)
		}
	}
}
func TestRevokedSessionCannotReturnFromOldRedisSnapshot(t *testing.T) {
	for _, cacheDown := range []bool{false, true} {
		f := sessions(t)
		g, d := f.issue(t)
		old := f.cache.rows[d]
		if cacheDown {
			f.cache.err = offline
		}
		if err := f.Logout(t.Context(), g.Token); err != nil {
			t.Fatal(err)
		}
		f.cache.err = nil
		f.cache.rows[d] = old
		for _, m := range []*SessionManager{f.SessionManager, NewSessionManager(f.db, f.cache, 2*time.Hour, false)} {
			if _, err := m.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
				t.Fatal("stale cache resurrected a revoked session", err)
			}
		}
	}
}
func TestAmbiguousRevocationRequiresSQL(t *testing.T) {
	f := sessions(t)
	g, d := f.issue(t)
	f.db.revokeErr = offline
	if err := f.Logout(t.Context(), g.Token); err == nil {
		t.Fatal("acknowledged failed revoke")
	}
	delete(f.db.rows, d) // Commit reached the database despite a lost response.
	if _, err := f.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("accepted uncertain rollback", err)
	}
}
func TestRefillAndLogoutCannotResurrectCredential(t *testing.T) {
	f := sessions(t)
	g, d := f.issue(t)
	delete(f.cache.rows, d)
	blocked, release := make(chan struct{}), make(chan struct{})
	f.cache.beforePut = func() { close(blocked); <-release }
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, err := f.AuthenticateSession(t.Context(), g.Token)
		if err != nil {
			t.Error(err)
		}
	}()
	<-blocked
	go func() {
		defer wg.Done()
		if err := f.Logout(t.Context(), g.Token); err != nil {
			t.Error(err)
		}
	}()
	close(release)
	wg.Wait()
	if _, err := f.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("refill outlived revoke", err)
	}
}

func TestSlidingExpiryUsesPersistedPolicyAndCommitsBeforeAcknowledgement(t *testing.T) {
	f := sessions(t)
	f.at = f.at.Truncate(time.Minute).Add(13 * time.Second)
	m := NewSessionManager(f.db, f.cache, 12*time.Minute, true)
	m.now = f.now
	f.SessionManager = m
	g, d := f.issue(t)
	record := f.db.rows[d]
	initial := f.at.Truncate(time.Minute).Add(13 * time.Minute)
	if !record.Sliding || record.Lifetime != 12*time.Minute || !record.ExpiresAt.Equal(initial) {
		t.Fatal("incorrect initial sliding window", record.ExpiresAt)
	}
	restarted := NewSessionManager(f.db, f.cache, 2*time.Hour, false)
	restarted.now = f.now
	m = restarted
	if err := m.Warm(t.Context()); err != nil || f.db.touches != 0 {
		t.Fatal("warming changed durable deadlines", err)
	}
	if _, err := m.AuthenticateSession(t.Context(), g.Token); err != nil || f.db.touches != 0 {
		t.Fatal("renewed twice during same minute", err)
	}
	f.at = f.at.Truncate(time.Minute).Add(2 * time.Minute)
	if _, err := m.AuthenticateSession(t.Context(), g.Token); err != nil {
		t.Fatal(err)
	}
	expires := f.at.Add(12 * time.Minute)
	if !f.db.rows[d].ExpiresAt.Equal(expires) || !f.cache.rows[d].ExpiresAt.Equal(expires) {
		t.Fatal("exact-boundary renewal incorrect")
	}
	f.at = f.at.Add(30 * time.Second)
	f.db.touchErr = offline
	if _, err := m.AuthenticateSession(t.Context(), g.Token); err == nil || !f.cache.rows[d].ExpiresAt.Equal(expires) {
		t.Fatal("advanced without committed renewal")
	}
	f.db.touchErr = nil
	f.cache.err = offline
	if _, err := m.AuthenticateSession(t.Context(), g.Token); err != nil {
		t.Fatal(err)
	}
	want := expires.Add(time.Minute)
	if !f.db.rows[d].ExpiresAt.Equal(want) {
		t.Fatal("renewal without Redis was not durable")
	}
	f.at = want
	f.cache.err = nil
	if _, err := m.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("renewed expired sliding session", err)
	}
}

func TestUnknownSessionDoesNotTrustRedisOrPolluteIndex(t *testing.T) {
	f := sessions(t)
	g, d := f.issue(t)
	saved := f.cache.rows[d]
	m := NewSessionManager(f.db, f.cache, time.Hour, false)
	m.now = f.now
	delete(f.db.rows, d)
	if _, err := m.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal("unwarmed cache created a session", err)
	}
	for _, bad := range []string{"", strings.Repeat("X", 42), strings.Repeat("*", 43)} {
		if _, err := m.AuthenticateSession(t.Context(), bad); !errors.Is(err, ErrInvalidCredential) {
			t.Fatal("accepted malformed credential", err)
		}
	}
	if len(m.index) != 0 || f.db.finds != 1 {
		t.Fatal("recorded unknown or malformed token")
	}
	f.at = saved.ExpiresAt.Add(time.Minute)
	f.issue(t)
	if _, ok := f.index[d]; ok {
		t.Fatal("expired verification data retained after unrelated activity")
	}
}

func TestSlidingDeadlineJustAfterMinuteBoundary(t *testing.T) {
	f := sessions(t)
	f.at = f.at.Truncate(time.Minute).Add(time.Nanosecond)
	m := NewSessionManager(f.db, f.cache, time.Minute, true)
	m.now = f.now
	f.SessionManager = m
	g, d := f.issue(t)
	if got, want := f.db.rows[d].ExpiresAt, f.at.Truncate(time.Minute).Add(2*time.Minute); !got.Equal(want) {
		t.Fatalf("issued expiry %v; want %v", got, want)
	}
	f.at = f.at.Add(time.Minute)
	if _, err := f.AuthenticateSession(t.Context(), g.Token); err != nil {
		t.Fatal(err)
	}
	if got, want := f.db.rows[d].ExpiresAt, f.at.Truncate(time.Minute).Add(2*time.Minute); !got.Equal(want) {
		t.Fatalf("renewed expiry %v; want %v", got, want)
	}
}
