package app

import (
	"mpcrm/internal/api"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/api/web"
	"mpcrm/internal/config"
)

// Account provisioning, password verification and integration keys remain separate providers.
func openHTTP(cfg config.Config, sessions web.Sessions) (*api.Server, error) {
	return api.Listen(cfg.HTTPAddress, web.NewRouter(cfg.HTTPTrustedOrigin, web.Providers{Sessions: sessions}), v1.NewRouter(nil))
}
