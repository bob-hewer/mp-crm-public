package app

import (
	"mpcrm/internal/api"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/api/web"
	"mpcrm/internal/config"
)

// Neither identity provider exists in this build. The routers expose the
// transport contract but cannot authenticate anyone until IAM is wired here.
func openHTTP(cfg config.Config) (*api.Server, error) {
	return api.Listen(cfg.HTTPAddress, web.NewRouter(cfg.HTTPTrustedOrigin, nil, nil), v1.NewRouter(nil))
}
