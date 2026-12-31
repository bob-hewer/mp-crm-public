package app

import (
	"context"
	"errors"
	"net"
	"strings"
	"time"

	"mpcrm/internal/api/web"
	"mpcrm/internal/clientip"
	"mpcrm/internal/config"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
)

type systemSettings struct {
	expressionMaxHops int
	*config.Settings
	installation installation
}

func (s systemSettings) Environment() (string, []config.Variable) {
	revision, rows := s.Settings.Environment()
	s.includeEffectiveDepth(rows)
	return revision, rows
}

func (s systemSettings) includeEffectiveDepth(rows []config.Variable) {
	for i := range rows {
		if rows[i].Name == "MP_EXPRESSION_MAX_HOPS" {
			rows[i].Effective = &s.expressionMaxHops
		}
	}
}

func (s systemSettings) Save(revision string, changes []config.Change, admin web.EnvironmentAdmin) (string, []config.Variable, error) {
	a := s.installation.app
	if a == nil {
		return s.Settings.Save(revision, changes)
	}
	if !a.admin.TryLock() {
		return "", nil, config.ErrSettingsConflict
	}
	// A restart takes over the lock until all new services are ready.
	background := false
	defer func() {
		if !background {
			a.admin.Unlock()
		}
	}()
	a.mu.Lock()
	available := a.state == ready && a.deadline.IsZero() && a.settings == s.Settings
	a.mu.Unlock()
	if !available {
		return "", nil, config.ErrSettingsConflict
	}
	next, restart, err := s.Prepare(revision, changes)
	if err != nil {
		return "", nil, err
	}
	candidate := s.installation
	candidate.settings = next
	candidate.cfg = next.Current()
	// Keep the existing internal listener. The installation controls the public port.
	candidate.cfg.HTTPAddress = s.installation.cfg.HTTPAddress
	if err := candidate.checkSettings(a.ordinary, changes, admin); err != nil {
		return "", nil, err
	}
	if !restart {
		revision, rows, err := s.Publish(revision, next)
		s.includeEffectiveDepth(rows)
		return revision, rows, err
	}
	if err := s.Stage(revision, next); err != nil {
		if !errors.Is(err, config.ErrSettingsConflict) {
			return "", nil, &config.InvalidSetting{Name: changes[0].Name, Code: "settings_unavailable"}
		}
		return "", nil, err
	}
	id, _ := next.Environment()
	a.setState("applying_settings", nil)
	background = true
	go a.restartSettings(candidate, admin)
	return id, nil, nil
}

// Do not bind a port, reconcile sessions, initialize a volume, migrate, run
// workers or contact workflow destinations while the current app is serving.
func (i installation) checkSettings(parent context.Context, changes []config.Change, admin web.EnvironmentAdmin) error {
	// A connection failure only identifies the service. Point to the edited
	// input for a single-field change without echoing driver diagnostics.
	field := func(prefix string) string {
		for _, change := range changes {
			if strings.HasPrefix(change.Name, prefix) {
				return change.Name
			}
		}
		return prefix + "HOST"
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	if err := i.checkProxy(ctx, admin); err != nil {
		return err
	}
	db, err := postgres.Open(ctx, i.cfg.Postgres)
	if err != nil {
		return &config.InvalidSetting{Name: field("DB_"), Code: "postgres_unavailable"}
	}
	defer db.Close()
	cache, err := redis.Open(ctx, i.cfg.Redis)
	if err != nil {
		return &config.InvalidSetting{Name: field("REDIS_"), Code: "redis_unavailable"}
	}
	defer cache.Close()
	loaded, err := i.prepare(ctx, db, false)
	if err != nil {
		if requiresMigration(err) {
			return &config.InvalidSetting{Name: "METADATA_DIR", Code: "migration_required"}
		}
		return &config.InvalidSetting{Name: changes[0].Name, Code: "installation_unavailable"}
	}
	if err := checkSession(ctx, db, loaded.identity, admin); err != nil {
		return &config.InvalidSetting{Name: "DB_NAME", Code: settingsFailure(err)}
	}
	return nil
}

// Use the login resolver for the actual Save request. A reset may restore
// another prepared route, which accepts direct clients by design.
func (i installation) checkProxy(ctx context.Context, admin web.EnvironmentAdmin) error {
	_, trusted, err := clientip.New(i.cfg.HTTPTrustedProxy).Resolve(ctx, admin.Source)
	switch {
	case err != nil && trusted:
		return &config.InvalidSetting{Name: "HTTP_TRUSTED_PROXY", Code: "invalid_forwarded_address"}
	case err != nil:
		return &config.InvalidSetting{Name: "HTTP_TRUSTED_PROXY", Code: "proxy_unavailable"}
	case admin.ReplacingProxy && !trusted:
		return &config.InvalidSetting{Name: "HTTP_TRUSTED_PROXY", Code: "proxy_mismatch"}
	}
	return nil
}

var errLogin = errors.New("login unavailable")
var errSessions = errors.New("session storage unavailable")

// Check the installation guard and notification hooks without repairing them
// or invoking the live loss handler. A stale copy must not strand the caller.
func checkSession(ctx context.Context, db *postgres.Service, identity string, admin web.EnvironmentAdmin) error {
	repo := db.SessionRepository()
	repo.ExpectIdentity(identity)
	if err := repo.Check(ctx); err != nil {
		return errSessions
	}
	record, err := repo.Find(ctx, admin.SessionDigest)
	if err != nil || record.SubjectID != admin.Principal.SubjectID {
		return errLogin
	}
	allowed, err := db.Accounts().IsAdministrator(ctx, admin.Principal)
	if err != nil || !allowed {
		return errLogin
	}
	return checkLogin(ctx, db)
}

func checkLogin(ctx context.Context, db *postgres.Service) error {
	// The same read as an anonymous GET /api/web/iam/auth. A fresh installation
	// offering setup would strand the administrator who submitted this change.
	setup, err := iam.NewRegistration(db.Accounts()).Available(ctx)
	if err != nil || setup {
		return errLogin
	}
	return nil
}

func (a *App) useInstallation(i installation) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.control = &operatorActions{pause: i.pause, launch: i.launch, needed: i.needed, migrate: i.migrate, clear: i.clear}
	a.settings = i.settings
}

func (a *App) restartSettings(next installation, admin web.EnvironmentAdmin) {
	defer a.admin.Unlock()
	a.mu.Lock()
	old, idle := a.services, a.drained
	a.mu.Unlock()
	// The old HTTP server drains the initiating PUT. Losing its response must
	// not cancel the operation, or permit a competing administrative action.
	err := old.stop(context.WithoutCancel(a.ordinary), idle)
	a.mu.Lock()
	a.services = nil
	a.mu.Unlock()
	if err != nil {
		a.setState(drainFailed, operatorError("MAINTENANCE_FAILED", "Settings drain incomplete. Restart the daemon and check mpcrm status.", err))
		return
	}
	runtime, err := next.launchChecked(a.ordinary, &admin)
	if err != nil {
		id, _ := next.settings.Environment()
		if a.ordinary.Err() != nil {
			return
		}
		a.setState("restoring_settings", nil)
		if saveErr := a.settings.Reject(id, settingsFailure(err)); saveErr != nil {
			a.setState(drainFailed, operatorError("MAINTENANCE_FAILED", "Cannot verify settings rollback. Check the accepted settings and storage before restarting CRM.", saveErr))
			return
		}
		runtime, err = a.control.launch(a.ordinary)
		if err != nil {
			a.setState(startPending, restoreError(err))
			return
		}
	} else {
		a.useInstallation(next)
	}
	a.attach(runtime)
}

func settingsFailure(err error) string {
	var listen *net.OpError
	var setting *config.InvalidSetting
	switch {
	case errors.As(err, &setting):
		return setting.Code
	case errors.Is(err, postgres.ErrUnavailable):
		return "postgres_unavailable"
	case errors.Is(err, redis.ErrUnavailable):
		return "redis_unavailable"
	case errors.Is(err, errSessions):
		return "sessions_unavailable"
	case errors.Is(err, errLogin):
		return "login_unavailable"
	case errors.Is(err, config.ErrSettingsConflict), errors.Is(err, config.ErrSettingsRollback):
		return "settings_unavailable"
	case errors.As(err, &listen):
		return "listener_unavailable"
	case requiresMigration(err):
		return "migration_required"
	default:
		return "installation_unavailable"
	}
}

func restoreError(err error) error {
	return errors.New("Previous settings retained. Cannot resume CRM (" + settingsFailure(err) + ").")
}
