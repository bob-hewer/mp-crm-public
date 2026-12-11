package app

import (
	"context"
	"errors"
	"fmt"
	"time"

	"mpcrm/internal/api"
	"mpcrm/internal/config"
	"mpcrm/internal/diagnostic"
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
	var web *api.Server
	if cfg.HTTPEnabled {
		web, err = openHTTP(cfg)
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
