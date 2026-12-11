package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// TestWideQueryMatrix is an opt-in performance test. Recreate the database for
// each shape so smaller cases cannot inherit the largest table's statistics.
func TestWideQueryMatrix(t *testing.T) {
	if os.Getenv("MPCRM_TEST_WIDE_QUERIES") != "1" {
		t.Skip("set MPCRM_TEST_WIDE_QUERIES=1 to measure wide queries")
	}
	for _, width := range []int{20, 100, 300} {
		for _, size := range []int{100, 1000, 10000} {
			t.Run(fmt.Sprintf("fields%d/rows%d", width, size), func(t *testing.T) {
				data := seedWideQuery(t, width, size)
				data.run(t, wideScenario{first: 1})
			})
		}
	}
}

// TestWideQueryFilterCost compares the same shape with and without a
// selective predicate. The count must cover the entire matching range.
func TestWideQueryFilterCost(t *testing.T) {
	if os.Getenv("MPCRM_TEST_WIDE_QUERIES") != "1" {
		t.Skip("set MPCRM_TEST_WIDE_QUERIES=1 to measure wide queries")
	}
	data := seedWideQuery(t, 300, 10000)
	const filter = "n0 >= 8500 and n0 < 9500"
	t.Run("page", func(t *testing.T) { data.run(t, wideScenario{first: 1}) })
	t.Run("filtered", func(t *testing.T) { data.run(t, wideScenario{search: "Row 9", filter: filter, first: 9000}) })
	t.Run("related", func(t *testing.T) {
		data.run(t, wideScenario{search: "Row 9", filter: filter + ` and team.name = "Sales" and n1 > n0`, first: 9000})
	})
	t.Run("count", func(t *testing.T) { data.run(t, wideScenario{search: "Row 9", filter: filter, count: 500}) })
}

type wideQueryData struct {
	repo   *aclFixture
	token  string
	fields []string
}

type wideScenario struct {
	search, filter string
	first, count   int
}

func (data wideQueryData) run(t *testing.T, scenario wideScenario) {
	query := map[string]any{}
	if scenario.count != 0 {
		query["countOnly"] = true
	} else {
		query["fields"] = data.fields
		query["limit"] = 100
	}
	if scenario.filter != "" {
		query["search"] = scenario.search
		query["filterText"] = scenario.filter
	}
	body, err := json.Marshal(query)
	if err != nil {
		t.Fatal(err)
	}
	for _, clients := range []int{1, 4} {
		t.Run(fmt.Sprintf("clients%d", clients), func(t *testing.T) {
			data.measure(t, clients, scenario, body)
		})
	}
}

func seedWideQuery(t *testing.T, width, size int) wideQueryData {
	ctx := t.Context()
	names := []string{"name", "team"}
	fields := map[string]any{"team": map[string]string{"type": "relation"}}
	columns := []string{"id", attr("name"), attr("teamId"), attr("createdAt"), attr("updatedAt"), attr("createdById"), attr("updatedById")}
	values := []string{"id", "'Row ' || n", "$1", "now()", "now()", "$2", "$2"}
	for i := range width - 2 {
		field := fmt.Sprintf("n%d", i)
		fields[field] = map[string]string{"type": "integer"}
		names = append(names, field)
		columns = append(columns, attr(field))
		values = append(values, fmt.Sprintf("n+%d", i))
	}
	object, err := json.Marshal(map[string]any{"fields": fields, "relations": map[string]any{"team": map[string]any{"targets": []string{"Group"}}}})
	if err != nil {
		t.Fatal(err)
	}
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Wide.json": {Data: object}})
	key, err := repo.service.Accounts().IssueRecordKey(ctx, admin, "Wide reader", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	create := func(object string, values map[string]any) string {
		row, err := repo.Create(ctx, admin, object, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	role := create("Role", map[string]any{"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": key.UserID}}})
	group := create("Group", map[string]any{"name": "Sales"})
	for _, grant := range []struct{ object, scope string }{{"Group", "all"}, {"Wide", "own"}} {
		policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: grant.scope}}}
		if err := repo.publishACL(ctx, admin, grant.object, policy); err != nil {
			t.Fatal(err)
		}
	}
	// Keep a forbidden row ahead of the visible page. The synthetic rows
	// bypass the command path only during setup, outside all measurements.
	_, err = repo.Create(ctx, admin, "Wide", records.Change{ID: "00000000-0000-4000-8000-000000000091", Values: map[string]any{"name": "Hidden"}})
	if err != nil {
		t.Fatal(err)
	}
	stmt := `WITH data AS MATERIALIZED (SELECT ('00000001-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid id,n FROM generate_series(1,$3::int) n),
  ids AS (INSERT INTO ` + accountIdentities + `(id,object_key) SELECT id,'Wide' FROM data RETURNING id),
  versions AS (INSERT INTO ` + lifecycle + `(id,version) SELECT id,1 FROM ids)
  INSERT INTO ` + objectTable("Wide") + "(" + strings.Join(columns, ",") + ") SELECT " + strings.Join(values, ",") + " FROM data"
	if _, err = pool.Exec(ctx, stmt, group, key.UserID, size); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{objectTable("Wide"), accountIdentities, lifecycle} {
		if _, err = pool.Exec(ctx, "ANALYZE "+table); err != nil {
			t.Fatal(err)
		}
	}
	return wideQueryData{repo, key.Token, names}
}

type wideQueryTrace struct {
	queries, pgxNS, linksNS atomic.Int64
}
type wideQueryStart struct {
	at   time.Time
	link bool
}
type wideTraceKey struct{}

func (tr *wideQueryTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	link := strings.HasPrefix(d.SQL, "SELECT e.") || strings.Contains(d.SQL, " FROM "+objectTable("Group")+" o WHERE o.id IN")
	return context.WithValue(ctx, wideTraceKey{}, wideQueryStart{time.Now(), link})
}
func (tr *wideQueryTrace) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	start := ctx.Value(wideTraceKey{}).(wideQueryStart)
	ns := time.Since(start.at).Nanoseconds()
	tr.queries.Add(1)
	tr.pgxNS.Add(ns)
	if start.link {
		tr.linksNS.Add(ns)
	}
}

type wideSample struct {
	ttfb, elapsed time.Duration
	body          []byte
}

func (data wideQueryData) measure(t *testing.T, clients int, scenario wideScenario, body []byte) {
	cfg := data.repo.pool.Config()
	trace := new(wideQueryTrace)
	cfg.ConnConfig.Tracer = trace
	pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	db := &Service{sessionPool: pool}
	handler := v1.NewRecordRouter(db.Accounts(), &recordhttp.Handler{Repository: db.Records(data.repo.snapshot), Snapshot: data.repo.snapshot})
	server := httptest.NewServer(handler)
	defer server.Close()
	client := server.Client()
	client.Timeout = 30 * time.Second
	client.Transport.(*http.Transport).DisableCompression = true
	url := server.URL + "/records/Wide/query"
	for _, phase := range []struct {
		name     string
		requests int
	}{{"cold", clients}, {"warm", 20}} {
		samples := make([]wideSample, phase.requests)
		var before, after runtime.MemStats
		trace.queries.Store(0)
		trace.pgxNS.Store(0)
		trace.linksNS.Store(0)
		runtime.ReadMemStats(&before)
		var wg sync.WaitGroup
		for i := range clients {
			wg.Go(func() {
				for j := i; j < len(samples); j += clients {
					sample, err := data.request(t.Context(), client, url, body)
					if err != nil {
						t.Error(err)
						return
					}
					samples[j] = sample
				}
			})
		}
		wg.Wait()
		runtime.ReadMemStats(&after)
		rss := wideRSS()
		if t.Failed() {
			return
		}
		var times []time.Duration
		var bytes int
		var ttfb, encode, decode time.Duration
		// Check and profile the wire representation outside HTTP and allocation
		// timings. Use the same row type and encoder as the Go JSON adapter.
		for _, sample := range samples {
			times = append(times, sample.elapsed)
			bytes += len(sample.body)
			ttfb += sample.ttfb
			var page records.QueryPage
			start := time.Now()
			if err := json.Unmarshal(sample.body, &page); err != nil {
				t.Fatal(err)
			}
			decode += time.Since(start)
			if scenario.count != 0 {
				if page.Total == nil || *page.Total != int64(scenario.count) || len(page.Items) != 0 || page.NextCursor != "" {
					t.Fatalf("expected count %d without rows or continuation", scenario.count)
				}
			} else if len(page.Items) != 100 {
				t.Fatalf("expected 100 rows, got %d", len(page.Items))
			}
			for i, row := range page.Items {
				// IDs are ordered by the deterministic numeric suffix assigned
				// above. A numeric cell must stay numeric after wire encoding.
				if len(row.Values) != len(data.fields)+1 || row.Values["teamName"] != "Sales" ||
					row.Values["name"] != fmt.Sprintf("Row %d", scenario.first+i) || row.Values["n0"] != float64(scenario.first+i) {
					t.Fatalf("wrong projection, order, ACL or relation for row %s", row.ID)
				}
			}
			start = time.Now()
			if err := json.NewEncoder(io.Discard).Encode(page); err != nil {
				t.Fatal(err)
			}
			encode += time.Since(start)
		}
		slices.Sort(times)
		n := len(samples)
		avg := func(d time.Duration) time.Duration { return (d / time.Duration(n)).Round(time.Microsecond) }
		t.Logf("%s n=%d sql/op=%.1f pgx=%s links=%s jsonDecode=%s jsonEncode=%s ttfb=%s http50=%s http95=%s bodyB=%d allocB=%d allocs=%d rssKiB=%s",
			phase.name, n, float64(trace.queries.Load())/float64(n),
			avg(time.Duration(trace.pgxNS.Load())), avg(time.Duration(trace.linksNS.Load())),
			avg(decode), avg(encode), avg(ttfb), times[(n-1)/2], times[(95*n-1)/100],
			bytes/n, (after.TotalAlloc-before.TotalAlloc)/uint64(n), (after.Mallocs-before.Mallocs)/uint64(n), rss)
	}
}

func wideRSS() string {
	data, err := os.ReadFile("/proc/self/status")
	if err == nil {
		for line := range strings.SplitSeq(string(data), "\n") {
			if strings.HasPrefix(line, "VmRSS:") {
				return strings.Fields(line)[1]
			}
		}
	}
	return "unavailable"
}

func (data wideQueryData) request(ctx context.Context, client *http.Client, url string, body []byte) (wideSample, error) {
	var s wideSample
	start := time.Now()
	var firstByte atomic.Int64
	trace := &httptrace.ClientTrace{GotFirstResponseByte: func() { firstByte.CompareAndSwap(0, time.Since(start).Nanoseconds()) }}
	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), "POST", url, bytes.NewReader(body))
	if err != nil {
		return wideSample{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+data.token)
	resp, err := client.Do(req)
	if err != nil {
		return wideSample{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return wideSample{}, fmt.Errorf("query returned HTTP %d", resp.StatusCode)
	}
	s.body, err = io.ReadAll(resp.Body)
	s.elapsed = time.Since(start)
	s.ttfb = time.Duration(firstByte.Load())
	return s, err
}
