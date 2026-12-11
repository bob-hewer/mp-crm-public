package app

import (
	"mpcrm/internal/api"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/api/web"
	"mpcrm/internal/config"
	"mpcrm/internal/iam"
)

// Account provisioning, password verification and integration keys remain separate providers.
func openHTTP(cfg config.Config, sessions *iam.SessionManager) (*api.Server, error) {
	p := web.Providers{}
	if sessions != nil {
		p.Sessions = sessions
		p.Ready = sessions.Ready
	}
	return api.Listen(cfg.HTTPAddress, web.NewRouter(cfg.HTTPTrustedOrigin, p), v1.NewRouter(nil))
}
