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

// Browser account services and versioned API keys have independent trust boundaries.
func openHTTP(cfg config.Config, sessions *iam.SessionManager, p web.Providers, data recordAPI) (*api.Server, error) {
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

	return api.Listen(cfg.HTTPAddress, web.NewRouter(cfg.HTTPTrustedOrigin, p), v1.NewStorageRouter(data.keys, p.RecordAPI, data.storage))
}

// A browser session remains usable only while its subject is a human CRM user.
// Check the current database identity even when the session itself came from Redis.
type accountSessions struct {
	*iam.SessionManager
	accounts *postgres.AccountRepository
}

func (s accountSessions) AuthenticateSession(ctx context.Context, token string) (iam.Session, error) {
	session, err := s.SessionManager.AuthenticateSession(ctx, token)
	if err != nil {
		return iam.Session{}, err
	}
	human, err := s.accounts.IsHumanUser(ctx, session.Principal.SubjectID)
	if err != nil {
		return iam.Session{}, err
	}
	if !human {
		return iam.Session{}, iam.ErrInvalidCredential
	}
	return session, nil
}

func webProviders(accounts *postgres.AccountRepository, sessions *iam.SessionManager, catalog *publication.Service, records *postgres.RecordRepository) web.Providers {
	accounts = accounts.WithCatalog(catalog.Snapshot)
	return web.Providers{
		Preferences:  accounts,
		Sessions:     accountSessions{sessions, accounts},
		Login:        iam.NewPasswordLogin(accounts, sessions.Issue),
		Registration: iam.NewRegistration(accounts), LoginRestrictions: accounts,
		Metadata: catalog, RecordKeys: accounts, RecordACL: catalog,
		IsAdministrator:   accounts.IsAdministrator,
		CanAccessResource: records.CanAccessResource,
	}
}
