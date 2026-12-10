//go:build !linux

package app

import (
	"context"
	"fmt"
	"net"
	"os"
	"runtime"

	"mpcrm/internal/protocol"
)

func unsupported() error {
	return fmt.Errorf("application control requires Linux or WSL (current platform: %s)", runtime.GOOS)
}

func ResolveSocket(string) (string, error)                              { return "", unsupported() }
func listenPrivate(string) (*os.File, net.Listener, error)              { return nil, nil, unsupported() }
func Detach(context.Context, *protocol.Catalog, string) (string, error) { return "", unsupported() }
