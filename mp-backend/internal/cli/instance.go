package cli

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

var ErrAlreadyRunning = errors.New("already_running: another instance owns the runtime directory")

// ChildCollisionExit identifies a detached child that lost the lock race.
const ChildCollisionExit = 73

const startupTimeout = 30 * time.Second
const statusInterval = 100 * time.Millisecond

type instance struct {
	ID    string
	PID   int64
	State string
}

// A successful reply alone is insufficient during a race between two detached parents.
func instanceStatus(ctx context.Context, c *Client, cwd string) (instance, error) {
	var data map[string]any
	err := c.Call(ctx, Request{Version: Version, Args: []string{"status"}, Cwd: cwd}, func(f Frame) error {
		if f.Type == "result" {
			data, _ = f.Data.(map[string]any)
		}
		return nil
	})
	if err != nil {
		return instance{}, err
	}
	pidNumber, _ := data["pid"].(json.Number)
	pid, err := pidNumber.Int64()
	versionNumber, _ := data["protocolVersion"].(json.Number)
	version, versionErr := versionNumber.Int64()
	id, _ := data["instanceId"].(string)
	state, _ := data["applicationState"].(string)
	if err != nil || versionErr != nil || version != Version || pid <= 0 || id == "" || state == "" {
		return instance{}, errors.New("incompatible status response")
	}
	return instance{id, pid, state}, nil
}
