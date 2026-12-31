package app

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"sync"
	"time"

	"mpcrm/internal/adapters/outbound"
	"mpcrm/internal/api"
	"mpcrm/internal/api/web"
	"mpcrm/internal/cli"
	"mpcrm/internal/cli/metadatacmd"
	"mpcrm/internal/config"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/diagnostic"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
	"mpcrm/resources"
)

func loadInstallation() (installation, error) {
	root, err := installationStateDir()
	if err != nil {
		return installation{}, err
	}
	settings, err := config.OpenSettings("", root)
	if err != nil {
		return installation{}, fmt.Errorf("load server configuration: %w", err)
	}
	return installation{cfg: settings.Current(), dir: root, settings: settings}, nil
}

// Called only after taking the instance lock. A command client never loads
// credentials or opens a database connection.
func openApplication(ctx context.Context) (*App, error) {
	i, err := loadInstallation()
	if err != nil {
		return nil, err
	}
	return i.open(ctx)
}

func (i installation) open(ctx context.Context) (*App, error) {
	a := New(nil, nil)
	i.app = a
	a.services = nil
	i.settings.DiscardTrial()
	a.useInstallation(i)
	hold, err := i.paused()
	if err != nil {
		return nil, err
	}
	if hold {
		// Even the first connection probe must wait for an explicit operator resume.
		a.state = paused
		return a, nil
	}
	runtime, err := i.launch(ctx)
	if requiresMigration(err) {
		a.state = migrationRequired
		log.Print("Migration required. Check mpcrm migrate status and run mpcrm migrate --start.")
		return a, nil
	}
	var issue *cli.CommandError
	if errors.As(err, &issue) && issue.Code == "INSTALLATION_FAILED" {
		a.setState(migrationFailed, err)
		return a, nil
	}
	if err != nil && i.settings.LastRestart().Failure != "" {
		// A dependency can still be offline after an interrupted restart. Keep
		// the private socket available until the operator can resume services.
		a.setState(startPending, restoreError(err))
		return a, nil
	}
	if err != nil {
		return nil, err
	}
	a.attach(runtime)
	return a, nil
}

func (i installation) launch(ctx context.Context) (*services, error) {
	return i.launchChecked(ctx, nil)
}

func (i installation) launchChecked(ctx context.Context, admin *web.EnvironmentAdmin) (*services, error) {
	cfg, stateDir := i.cfg, i.dir
	startup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if admin != nil {
		if err := i.checkProxy(startup, *admin); err != nil {
			return nil, err
		}
	}
	db, err := postgres.Open(startup, cfg.Postgres)
	if err != nil {
		return nil, err
	}
	cache, err := redis.Open(startup, cfg.Redis)
	if err != nil {
		return nil, errors.Join(err, db.Close())
	}
	check, stop := context.WithTimeout(ctx, 90*time.Second)
	defer stop()
	loaded, err := i.prepare(check, db, false, cache)
	// The target may have changed during drain. Reject it before starting
	// session recovery, which can mark an incident in shared installation state.
	if err == nil && admin != nil {
		err = checkSession(check, db, loaded.identity, *admin)
	}
	if err != nil {
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	local, adapters, catalog := loaded.local, loaded.adapters, loaded.catalog
	queue, storageRepo, hookKey := loaded.queue, loaded.files, loaded.hookKey
	// A missing disk cannot prevent cloud writes or recovery on another destination.
	if err := local.InitializeLocalVolume(); err != nil {
		log.Print("file storage: local data volume unavailable or not recognized")
	}
	files := storage.NewService(storageRepo, adapters, nil).WithUploadLimit(cfg.MaxUploadBytes)
	db.SetRestoreFiles(files)
	// The service cleanup below owns cancellation after the HTTP drain.
	lifetime := context.WithoutCancel(ctx)
	sessions, stopSessions := openSessions(lifetime, db, cache, cfg, filepath.Join(stateDir, "sessions"), loaded.identity)
	// Controllers using the same database endpoint share drafts across restarts.
	// No credentials or per-process session cache generation belong to this key.
	namespace := fmt.Sprintf("%s:%d/%s", cfg.Postgres.Host, cfg.Postgres.Port, cfg.Postgres.Database)
	draftStore := cache.NewDraftStore(namespace)
	store := db.Records(catalog.Snapshot).WithRolePublication(catalog.PublishPendingRoles).WithDraftExpiry(draftStore.DraftExpiry)
	client := outbound.NewClient()
	hooks, err := integrations.NewOutbound(store, hookKey, client.Post)
	if err != nil {
		stopSessions()
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	store = store.WithOutgoingRules(hooks).WithWorkflowTransport(hooks).WithWorkflowRequests(integrations.WorkflowRequests{Origins: cfg.WorkflowHTTPOrigins, Send: client.Request})
	adminJobs, handlers := jobServices(queue, store, catalog.Snapshot, store.FileRepair(files))
	handlers.Register(integrations.OutboundGroup, integrations.OutboundKind, hooks.Run, nil)
	handlers.Register(bulk.Group, postgres.UploadCleanupKind, store.UploadCleanup(files), nil)
	handlers.Register(bulk.Group, postgres.AttachmentPlacementKind, store.PlaceAttachments(files), nil)
	catalog.RegisterSchemaPlans(handlers)
	handlers.Register(bulk.Group, postgres.ReservationCleanupKind, store.RunReservationCleanup, nil)
	handlers.Register(bulk.Group, postgres.ReplayCleanupKind, store.RunReplayCleanup, nil)
	registerPush(handlers, store, cfg.HTTPTrustedOrigin)
	handlers.RegisterRecovery(workflows.Group, workflows.JobKind, store.RunWorkflow)
	handlers.RegisterRecovery(workflows.Group, workflows.ScheduleKind, store.RunOccurrence)
	handlers.RegisterRecovery(workflows.Group, postgres.TaskJobKind, store.RunTaskJob)
	runner := jobs.NewRunner(queue, handlers, db.BackgroundSlots())
	store = store.WithWorkflowWake(runner.Wake)
	var web *api.Server
	if cfg.HTTPEnabled {
		accounts := db.Accounts().WithLoginLimits(cfg.LoginLimits)
		accounts = accounts.WithPreferenceCache(cache.NewPreferenceCache(loaded.identity))
		data := recordAPI{repository: store, drafts: drafts.NewService(draftStore, store), keys: accounts, snapshot: catalog.Snapshot}
		providers := webProviders(accounts, sessions, catalog, store)
		providers.Environment = systemSettings{Settings: i.settings, installation: i, expressionMaxHops: catalog.Snapshot().MaxHops()}
		providers.Webhooks = hooks
		providers.Jobs = adminJobs
		providers.StorageStatus = files.Status
		providers.StorageProbe = files.ProbeConnection
		providers.StorageOAuth = storage.NewOAuthFlows(cfg.HTTPTrustedOrigin, adapters, storageRepo.GetConnection)
		providers.StorageFolders = adapters
		providers.Storage = storageRepo.WithCatalog(catalog.Snapshot)
		data.storage = fileAPI(files, store)
		var login *addressLogin
		if admin != nil && i.app.settings.Current().HTTPTrustedOrigin != cfg.HTTPTrustedOrigin {
			login = newAddressLogin(i.app.settings, accounts, sessions)
		}
		var verify func() error
		if admin != nil || i.settings != nil && i.settings.LastRestart().Failure != "" {
			verify = func() error {
				if !sessions.Ready() {
					return errLogin
				}
				if admin == nil {
					return checkLogin(check, db)
				}
				if err := checkSession(check, db, loaded.identity, *admin); err != nil {
					return err
				}
				if login != nil {
					return i.settings.VerifyTrial()
				}
				return i.settings.Confirm()
			}
		}
		web, err = openCheckedHTTP(cfg, sessions, providers, data, verify, login)
		if err == nil && login != nil {
			err = login.serve(ctx, web, i)
		}
		if err != nil {
			stopSessions()
			return nil, errors.Join(fmt.Errorf("listen for HTTP: %w", err), cache.Close(), db.Close())
		}
	}

	jobCtx, stopJobs := context.WithCancel(lifetime)
	jobsDone := make(chan struct{})
	go func() {
		defer close(jobsDone)
		var workers sync.WaitGroup
		workers.Go(func() { runner.Run(jobCtx) })
		workers.Go(func() { files.MonitorWarnings(jobCtx) })
		workers.Wait()
	}()
	runtime := &services{
		providers: []CommandProvider{
			diagnostic.Service{}, db, cache,
			metadatacmd.Operator{Publisher: catalog},
			jobsOperator{queues: queue},
			storageOperator{files: files},
			loginOperator{reset: db.Accounts().ResetLoginIPAsOperator},
		},
		quiesce: func(ctx context.Context) error {
			stopJobs()
			if web != nil {
				return errors.Join(web.Shutdown(ctx), web.Err())
			}
			return nil
		},
		cleanup: func(ctx context.Context) error {
			// A diagnostic writer can stall. Respect the daemon shutdown budget.
			var jobErr error
			select {
			case <-jobsDone:
			case <-ctx.Done():
				jobErr = ctx.Err()
			}
			stopSessions()
			return errors.Join(jobErr, cache.Close(), db.Close())
		},
	}
	if web != nil {
		runtime.watch = func(failed func()) {
			go func() {
				<-web.Done()
				if web.Err() != nil {
					failed()
				}
			}()
		}
	}
	return runtime, nil
}

func databaseCatalogService(directory, state string, db *postgres.Service) *publication.Service {
	return publication.New(resources.Factory(), instance.NewFiles(directory, state), publication.Acceptance{
		SchemaPlans:              db,
		Verify:                   db.VerifyCatalog,
		Purge:                    db.PurgeCatalogMember,
		Apply:                    db.PublishCatalogExpected,
		RoleKeys:                 db.RoleKeys,
		PendingRoleKeys:          db.PendingRoleKeys,
		Current:                  db.CatalogPublication,
		SourceFiles:              db.CatalogSourceFiles,
		Layers:                   db.CatalogLayers,
		LegacyACL:                db.LegacyRecordACL,
		PublishObjectACL:         db.PublishObjectACL,
		PublishRoleDefinition:    db.PublishRoleDefinition,
		PublishRoleCopy:          db.PublishRoleCopy,
		PublishObjectDefinitions: db.PublishObjectDefinitions,
		FieldHasValues:           db.FieldHasValues,
		PublishFieldOption:       db.PublishFieldOption,
		PublishRestore:           db.PublishRestore,
		PublishImport:            db.PublishImport,
		PublishSheetImport:       db.PublishSheetImport,
	}, db.PrepareRecordModel)
}

// Keep session recovery running until all web requests have drained.
func openSessions(parent context.Context, db *postgres.Service, cache *redis.Service, cfg config.Config, dir, namespace string) (*iam.SessionManager, func()) {
	repo := db.SessionRepository()
	manager := iam.NewSessionManager(repo, cache.NewSessionCache(namespace), cfg.SessionTTL, cfg.SessionSlidingExpiration)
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
