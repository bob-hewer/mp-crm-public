package app

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
)

// Keep the installation identity and pending recovery outside the database being checked.
type sessionWitness struct {
	dir  string
	mu   sync.Mutex
	loss bool
}
type sessionIdentity interface {
	Prepare(context.Context, bool) error
	Identity(context.Context) (string, error)
	ExpectIdentity(string)
}
type restoredSessions interface{ RevokeAll(context.Context) error }

func sessionStateDir() (string, error) {
	root := os.Getenv("XDG_STATE_HOME")
	if !filepath.IsAbs(root) {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		root = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(root, "mpcrm", "sessions"), nil
}

var identityPattern = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

func (w *sessionWitness) bind(ctx context.Context, repo sessionIdentity) error {
	if err := os.MkdirAll(w.dir, 0700); err != nil {
		return err
	}
	path := filepath.Join(w.dir, "identity")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		_, installed := os.Stat(filepath.Join(w.dir, "installed"))
		if installed != nil && !errors.Is(installed, os.ErrNotExist) {
			return installed
		}
		_, incident := os.Stat(filepath.Join(w.dir, "recovery-required"))
		if incident != nil && !errors.Is(incident, os.ErrNotExist) {
			return incident
		}
		if err := repo.Prepare(ctx, errors.Is(installed, os.ErrNotExist) && errors.Is(incident, os.ErrNotExist)); err != nil {
			return err
		}
		id, err := repo.Identity(ctx)
		if err != nil {
			return err
		}
		if !identityPattern.MatchString(id) {
			return errors.New("invalid database session identity")
		}
		if err := w.createMarker("identity", id); err != nil {
			return err
		}
		data, err = os.ReadFile(path)
		if err != nil {
			return err
		}
		if strings.TrimSpace(string(data)) != id {
			return fmt.Errorf("%w: session database already bound", iam.ErrSessionDataLoss)
		}
	} else if err != nil {
		return err
	}
	id := strings.TrimSpace(string(data))
	if !identityPattern.MatchString(id) {
		return fmt.Errorf("%w: invalid installation identity", iam.ErrSessionDataLoss)
	}
	repo.ExpectIdentity(id)
	return nil
}

// Publish a fully written file without replacing an earlier installation's identity.
func (w *sessionWitness) createMarker(name, value string) error {
	f, err := os.CreateTemp(w.dir, ".session-marker-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.WriteString(value + "\n"); err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	err = os.Link(f.Name(), filepath.Join(w.dir, name))
	if err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return w.syncDir()
}
func (w *sessionWitness) syncDir() error {
	dir, err := os.Open(w.dir)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
func (w *sessionWitness) recordLoss(suspend func()) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	// Once the marker lock is held, no new recovery scan can miss this incident.
	suspend()
	w.loss = true
	if _, err := os.Stat(filepath.Join(w.dir, "recovery-required")); err == nil {
		return nil
	}
	err := w.createMarker("recovery-required", "revoke restored browser sessions before serving")
	if err == nil {
		log.Print("Session storage lost or replaced; browser IAM suspended. Restore the verified database and retain installation state. Restored sessions will be revoked.")
	}
	return err
}
func (w *sessionWitness) recover(ctx context.Context, repo restoredSessions) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	path := filepath.Join(w.dir, "recovery-required")
	_, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) && !w.loss {
		return nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err = repo.RevokeAll(ctx); err != nil {
		return err
	}
	if err = os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err = w.syncDir(); err != nil {
		return err
	}
	w.loss = false
	log.Print("Verified session storage restored; previous sessions revoked before cache reconciliation")
	return nil
}

type monitoredSessions struct {
	*iam.SessionManager
	witness *sessionWitness
	repo    *postgres.SessionRepository
}

func (s *monitoredSessions) Fault(err error) {
	s.Suspend()
	if errors.Is(err, iam.ErrSessionDataLoss) {
		if err := s.witness.recordLoss(s.Suspend); err != nil {
			log.Print("Could not persist session recovery marker; browser IAM remains unavailable")
		}
	}
}
func (s *monitoredSessions) Reconcile(ctx context.Context) error {
	return s.SessionManager.ReconcileAfter(ctx, func(ctx context.Context) error { return s.witness.recover(ctx, s.repo) })
}

// Startup can serve 503 while waiting for a verified store to return. The
// process never treats a failed check of an established database as a fresh install.
func (s *monitoredSessions) run(ctx context.Context, attempted chan struct{}) {
	var once sync.Once
	first := func() { once.Do(func() { close(attempted) }) }
	defer first()
	warned := false
	for ctx.Err() == nil {
		probe, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := s.witness.bind(probe, s.repo)
		cancel()
		if err == nil {
			break
		}
		s.Fault(err)
		if !warned {
			log.Print("Browser IAM unavailable: cannot verify session installation; retrying")
			warned = true
		}
		first()
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
	if ctx.Err() != nil {
		return
	}
	monitor := postgres.NewSessionMonitor(s.repo, s)
	done := make(chan struct{})
	go func() { defer close(done); monitor.Run(ctx) }()
	select {
	case <-monitor.InitialAttempt():
		first()
	case <-done:
		return
	case <-ctx.Done():
	}
	<-done
}
