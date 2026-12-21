package app

import (
	"context"

	"mpcrm/internal/api"
	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/api/web"
	"mpcrm/internal/clientip"
	"mpcrm/internal/config"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/storage/httpapi"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
)

type recordAPI struct {
	storage    httpapi.Public
	drafts     recordhttp.DraftService
	repository records.Repository
	keys       v1.APIKeys
	snapshot   func() *metadata.Catalog
}

func fileAPI(files *storage.Service, repo *postgres.RecordRepository) httpapi.Public {
	return httpapi.Public{Files: files, Allowed: repo.CanAccessStorage, Attachments: storage.Attachments{Files: files, Claims: repo}}
}

// Browser account services and versioned API keys have independent trust boundaries.
func openHTTP(cfg config.Config, sessions *iam.SessionManager, p web.Providers, data recordAPI) (*api.Server, error) {
	return openCheckedHTTP(cfg, sessions, p, data, nil, nil)
}

func openCheckedHTTP(cfg config.Config, sessions *iam.SessionManager, p web.Providers, data recordAPI, check func() error, login *addressLogin) (*api.Server, error) {
	p.ClientIP = clientip.New(cfg.HTTPTrustedProxy)
	if sessions != nil {
		if p.Sessions == nil {
			p.Sessions = sessions
		}
		p.Ready = sessions.Ready
	}
	if data.repository != nil {
		p.RecordAPI = &recordhttp.Handler{Repository: data.repository, Drafts: data.drafts, Snapshot: data.snapshot}
	}

	p.Attachments = data.storage
	public := v1.NewStorageRouter(data.keys, p.RecordAPI, data.storage)
	if login != nil {
		browser, gated := login.handlers(cfg.HTTPTrustedOrigin, p, public)
		return api.ListenChecked(cfg.HTTPAddress, browser, gated, check)
	}
	return api.ListenChecked(cfg.HTTPAddress, web.NewRouter(cfg.HTTPTrustedOrigin, p), public, check)
}

// A browser session remains usable only while its subject is a human CRM user.
// Check both the database identity and revocation even on a Redis hit.
type accountSessions struct {
	*iam.SessionManager
	accounts *postgres.AccountRepository
}

func (s accountSessions) AuthenticateSession(ctx context.Context, token string) (iam.Session, error) {
	session, err := s.SessionManager.AuthenticateSession(ctx, token)
	if err != nil {
		return iam.Session{}, err
	}
	active, err := s.accounts.IsCurrentSession(ctx, session.Principal.SubjectID, token)
	if err != nil {
		return iam.Session{}, err
	}
	if !active {
		return iam.Session{}, iam.ErrInvalidCredential
	}
	return session, nil
}

func webProviders(accounts *postgres.AccountRepository, sessions *iam.SessionManager, catalog *publication.Service, records *postgres.RecordRepository) web.Providers {
	accounts = accounts.WithCatalog(catalog.Snapshot)
	return web.Providers{
		Profile: records, Invitations: accounts, Credentials: accounts, Administrators: records,
		Live: records, Collaboration: records, Push: records,
		Preferences:  accounts,
		Sessions:     accountSessions{sessions, accounts},
		Login:        iam.NewPasswordLogin(accounts, sessions.Issue),
		Registration: iam.NewRegistration(accounts), LoginRestrictions: accounts,
		Metadata: catalog, RecordKeys: accounts, RecordACL: catalog,
		IsAdministrator:   accounts.IsAdministrator,
		CanAccessResource: records.CanAccessResource,
	}
}
