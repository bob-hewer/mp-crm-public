//go:build !linux

package cli

import (
	"context"
	"fmt"
	"net"
	"os"
	"runtime"
)

func unsupported() error {
	return fmt.Errorf("application control requires Linux or WSL (current platform: %s)", runtime.GOOS)
}

func ResolveSocket(string) (string, error)                 { return "", unsupported() }
func ListenPrivate(string) (*os.File, net.Listener, error) { return nil, nil, unsupported() }
func Detach(context.Context, string) (string, error)       { return "", unsupported() }

func InstanceActive(string) (bool, error) { return false, unsupported() }
