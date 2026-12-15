package app

import (
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"

	"mpcrm/internal/cli"
	"mpcrm/internal/core/jobs"
)

type queueStatsFixture struct{}

func (queueStatsFixture) Statistics(context.Context) ([]jobs.Stats, error) {
	now := time.Now()
	return []jobs.Stats{{Group: "bulk", Queued: 2, OldestQueuedAt: &now, OldestAgeSeconds: 12}, {Group: "workflows", Running: 1}}, nil
}
func TestJobsStatusPrintsAllOrSelectedGroups(t *testing.T) {
	op := jobsOperator{queues: queueStatsFixture{}}
	server := cli.NewHTTPServer(func(ctx context.Context, r cli.Request, out, diag io.Writer) error {
		return cli.RunRemote(ctx, r.Args, out, diag, []*cobra.Command{op.Commands()})
	}, nil, nil)
	for _, tt := range []struct {
		group string
		count int
	}{{"", 2}, {"bulk", 1}, {"unknown", 0}} {
		args := []string{"jobs", "status"}
		if tt.group != "" {
			args = append(args, tt.group)
		}
		b, _ := json.Marshal(cli.Request{Version: cli.Version, Args: args, Cwd: "/"})
		req := httptest.NewRequest("POST", "/command", strings.NewReader(string(b)))
		req.Header.Set("Content-Type", "application/json")
		w := commandRecorder{httptest.NewRecorder()}
		server.Handler.ServeHTTP(w, req)
		lines := strings.Split(strings.TrimSpace(w.Body.String()), "\n")
		var result struct {
			Type     string `json:"type"`
			ExitCode int    `json:"exitCode"`
			Data     struct {
				Groups []jobs.Stats `json:"groups"`
			} `json:"data"`
		}
		if err := json.Unmarshal([]byte(lines[len(lines)-1]), &result); err != nil || result.Type != "result" || (result.ExitCode == 0) != (tt.count > 0) || len(result.Data.Groups) != tt.count {
			t.Fatal(w.Body, err)
		}
		if tt.count > 0 && (result.Data.Groups[0].Group != "bulk" || result.Data.Groups[0].OldestAgeSeconds != 12 || !strings.Contains(w.Body.String(), "oldest=12s")) {
			t.Fatal(w.Body)
		}
	}
}
