package app

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"time"

	"mpcrm/internal/api"
	"mpcrm/internal/config"
	"mpcrm/internal/diagnostic"
	"mpcrm/internal/drafts"
	"mpcrm/internal/iam"
	"mpcrm/internal/metadata"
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
	stateDir, err := installationStateDir()
	if err != nil {
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	catalog := databaseCatalogService(cfg.MetadataDir, filepath.Join(stateDir, "metadata"), db)
	// Database discovery and DDL have a separate budget from connection probes.
	migration, stopMigration := context.WithTimeout(ctx, 90*time.Second)
	defer stopMigration()
	if err = catalog.Publish(migration); err != nil {
		return nil, errors.Join(fmt.Errorf("initialize CRM metadata: %w", err), cache.Close(), db.Close())
	}
	sessions, stopSessions := openSessions(ctx, db, cache, cfg, filepath.Join(stateDir, "sessions"))
	var web *api.Server
	if cfg.HTTPEnabled {
		accounts := db.Accounts()
		store := db.Records(catalog.Snapshot)
		// Controllers using the same database endpoint share drafts across restarts.
		// No credentials or per-process session cache generation belong to this key.
		namespace := fmt.Sprintf("%s:%d/%s", cfg.Postgres.Host, cfg.Postgres.Port, cfg.Postgres.Database)
		data := recordAPI{repository: store, drafts: drafts.NewService(cache.NewDraftStore(namespace), store), keys: accounts, snapshot: catalog.Snapshot}
		web, err = openHTTP(cfg, sessions, webProviders(accounts, sessions, catalog), data)
		if err != nil {
			stopSessions()
			return nil, errors.Join(fmt.Errorf("listen for HTTP: %w", err), cache.Close(), db.Close())
		}
	}

	app := New([]CommandProvider{diagnostic.Service{}, db, cache, catalog}, func(ctx context.Context) error {
		// In web mode, drain the HTTP handlers before releasing their clients.
		var webErr error
		if web != nil {
			webErr = errors.Join(web.Shutdown(ctx), web.Err())
		}
		stopSessions()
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

func databaseCatalogService(directory, state string, db *postgres.Service) *metadata.Service {
	s := metadata.NewService(directory, state, db.PublishCatalogExpected, db.CatalogPublication)
	s.PrepareRecords(db.PrepareRecordModel)
	s.PublishObjectACL = db.PublishObjectACL
	s.LegacyACL = db.LegacyRecordACL
	return s
}

// Keep session recovery running until all web requests have drained.
func openSessions(parent context.Context, db *postgres.Service, cache *redis.Service, cfg config.Config, dir string) (*iam.SessionManager, func()) {
	repo := db.SessionRepository()
	manager := iam.NewSessionManager(repo, cache.NewSessionCache(), cfg.SessionTTL, cfg.SessionSlidingExpiration)
	manager.Suspend()
	service := &monitoredSessions{manager, &sessionWitness{dir: dir}, repo}
	manager.SetIntegrityHandler(service.Fault)
	ctx, cancel := context.WithCancel(parent)
	done, attempted := make(chan struct{}), make(chan struct{})
	go func() { defer close(done); service.run(ctx, attempted) }()
	select {
	case <-attempted:
	case <-ctx.Done():
	}
	return manager, func() { cancel(); <-done }
}
