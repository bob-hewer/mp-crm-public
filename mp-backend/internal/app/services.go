package app

import (
	"context"
	"errors"
	"fmt"
	"time"

	"mpcrm/internal/api"
	"mpcrm/internal/config"
	"mpcrm/internal/diagnostic"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
)

// Called only after taking the instance lock. A command client never loads
// credentials or opens a database connection.
func openApplication(ctx context.Context) (*App, error) {
	cfg, err := config.Load("")
	if err != nil {
		return nil, fmt.Errorf("load server configuration: %w", err)
	}
	startup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	db, err := postgres.Open(startup, cfg.Postgres)
	if err != nil {
		return nil, err
	}
	cache, err := redis.Open(startup, cfg.Redis)
	if err != nil {
		return nil, errors.Join(err, db.Close())
	}
	sessions, err := openSessions(ctx, db, cache, cfg)
	if err != nil {
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	var web *api.Server
	if cfg.HTTPEnabled {
		web, err = openHTTP(cfg, sessions)
		if err != nil {
			return nil, errors.Join(fmt.Errorf("listen for HTTP: %w", err), cache.Close(), db.Close())
		}
	}

	app := New([]CommandProvider{diagnostic.Service{}, db, cache}, func(ctx context.Context) error {
		// In web mode, drain the HTTP handlers before releasing their clients.
		var webErr error
		if web != nil {
			webErr = errors.Join(web.Shutdown(ctx), web.Err())
		}
		return errors.Join(webErr, cache.Close(), db.Close())
	})
	if web != nil {
		go func() {
			<-web.Done()
			if web.Err() != nil {
				app.requestShutdown()
			}
		}()
	}
	return app, nil
}

// Open a fresh cache generation before the first HTTP request can observe it.
func openSessions(ctx context.Context, db *postgres.Service, cache *redis.Service, cfg config.Config) (*iam.SessionManager, error) {
	repo, err := db.OpenSessionRepository(ctx)
	if err != nil {
		return nil, fmt.Errorf("prepare session storage: %w", err)
	}
	sessions := iam.NewSessionManager(repo, cache.NewSessionCache(), cfg.SessionTTL, cfg.SessionSlidingExpiration)
	if err := sessions.Warm(ctx); err != nil {
		return nil, fmt.Errorf("restore session cache: %w", err)
	}
	return sessions, nil
}
