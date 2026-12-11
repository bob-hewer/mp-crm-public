package app

import (
	"context"

	"mpcrm/internal/api"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/api/web"
	"mpcrm/internal/config"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
)

// Browser account services and versioned API keys have independent trust boundaries.
func openHTTP(cfg config.Config, sessions *iam.SessionManager, p web.Providers) (*api.Server, error) {
	if sessions != nil {
		if p.Sessions == nil {
			p.Sessions = sessions
		}
		p.Ready = sessions.Ready
	}
	return api.Listen(cfg.HTTPAddress, web.NewRouter(cfg.HTTPTrustedOrigin, p), v1.NewRouter(nil))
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

func webProviders(accounts *postgres.AccountRepository, sessions *iam.SessionManager, catalog *catalogService) web.Providers {
	return web.Providers{
		Sessions:          accountSessions{sessions, accounts},
		Login:             iam.NewPasswordLogin(accounts.Credential, sessions.Issue),
		Registration:      iam.NewRegistration(accounts),
		Metadata:          catalog,
		CanManageMetadata: accounts.CanManageMetadata,
	}
}
