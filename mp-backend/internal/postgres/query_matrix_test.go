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

// The extended matrix exercises real ACL decisions on the picker and its
// candidates. Share the fixture between the mixed page and filtered picker.
func TestWideRelationMatrix(t *testing.T) {
	if os.Getenv("MPCRM_TEST_WIDE_QUERIES") != "1" {
		t.Skip("set MPCRM_TEST_WIDE_QUERIES=1 to measure relation queries")
	}
	for _, width := range []int{20, 100, 300} {
		for _, size := range []int{100, 1000, 10000} {
			t.Run(fmt.Sprintf("fields%d/rows%d", width, size), func(t *testing.T) {
				data := seedWide(t, width, size, true)
				t.Run("mixed", func(t *testing.T) { data.run(t, wideScenario{first: 1}) })
				t.Run("picker", func(t *testing.T) { data.run(t, wideScenario{first: 1, picker: true}) })
			})
		}
	}
}

type wideQueryData struct {
	anchor string
	repo   *aclFixture
	token  string
	fields []string
}

type wideScenario struct {
	picker         bool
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
	if scenario.picker {
		query["candidateField"] = "choice"
		query["source"] = records.QuerySource{Object: "Picker", ID: data.anchor}
		query["filterText"] = `stored >= 2 and groupLabel = "Sales" and contactsKind contains "email"`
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
	return seedWide(t, width, size, false)
}

func seedWide(t *testing.T, width, size int, mixed bool) wideQueryData {
	ctx := t.Context()
	names := []string{"name", "team"}
	fields := map[string]any{"team": map[string]string{"type": "relation"}}
	columns := []string{"id", attr("name"), attr("teamId"), attr("createdAt"), attr("updatedAt"), attr("createdById"), attr("updatedById")}
	values := []string{"id", "'Row ' || n", "$1", "now()", "now()", "$2", "$2"}
	relations := map[string]any{"team": map[string]any{"targets": []string{"Group"}}}
	files := fstest.MapFS{}
	scopes := []string{iam.RecordReadScope}
	if mixed {
		files["definition/objects/Picker.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"threshold":{"type":"integer"},"choice":{"type":"relation","settings":{"filters":{"Wide":[{"op":"gte","field":"n0","value":{"source":"threshold"}}]}}}},"relations":{"choice":{"targets":["Wide"]}}}`)}
		scopes = append(scopes, iam.RecordWriteScope)
		fields["members"] = map[string]string{"type": "relation_many"}
		fields["contacts"] = map[string]string{"type": "multi_contact"}
		names = append(names, "contacts")
		columns = append(columns, attr("contacts"))
		values = append(values, `'[{"kind":"email","value":"demo@example.test","label":"Office"}]'::jsonb`)
		relations["members"] = relations["team"]
		fields["groupLabel"] = json.RawMessage(`{"type":"lookup","settings":{"calculation":{"path":"team.name"}}}`)
		fields["stored"] = json.RawMessage(`{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{n0} * 2"}}}`)
		fields["memberCount"] = json.RawMessage(`{"type":"rollup","settings":{"calculation":{"path":"members.name","aggregate":"count"}}}`)
		names = append(names, "groupLabel", "stored", "memberCount", "members")
		columns = append(columns, attr("stored"))
		values = append(values, "n*2")
	}
	for i := range width - len(names) {
		field := fmt.Sprintf("n%d", i)
		fields[field] = map[string]string{"type": "integer"}
		names = append(names, field)
		columns = append(columns, attr(field))
		values = append(values, fmt.Sprintf("n+%d", i))
	}
	object, err := json.Marshal(map[string]any{"fields": fields, "relations": relations})
	if err != nil {
		t.Fatal(err)
	}
	files["definition/objects/Wide.json"] = &fstest.MapFile{Data: object}
	repo, pool, admin := aclRecordFixture(t, files)
	key, err := repo.service.Accounts().IssueRecordKey(ctx, admin, "Wide reader", scopes)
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
	data := wideQueryData{repo: repo, token: key.Token, fields: names}
	if mixed {
		var grants []records.RoleGrant
		for _, action := range []string{"read", "update", "relate"} {
			grants = append(grants, records.RoleGrant{RoleID: role, Action: action, Scope: "all"})
		}
		if err := repo.publishACL(ctx, admin, "Picker", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
		data.anchor = create("Picker", map[string]any{"name": "Pick", "threshold": 1})
		edges := edgeTable("Wide", "members")
		if _, err := pool.Exec(ctx, "INSERT INTO "+edges+"(id,source_id,target_id) SELECT gen_random_uuid(),id,$1 FROM "+objectTable("Wide"), group); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, "ANALYZE "+edges); err != nil {
			t.Fatal(err)
		}
	}
	return data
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

// Keep instrumentation in the opt-in fixture. The repository interval
// includes pgx, projection, byte accounting and transaction completion.
// v1 encodes the whole page between WriteHeader and its first Write.
type wideRepository struct {
	*RecordRepository
	queryNS atomic.Int64
}

func (r *wideRepository) Query(ctx context.Context, p iam.Principal, object string, q records.Query) (records.QueryPage, error) {
	started := time.Now()
	page, err := r.RecordRepository.Query(ctx, p, object, q)
	r.queryNS.Add(time.Since(started).Nanoseconds())
	return page, err
}

type wideResponse struct {
	http.ResponseWriter
	start    time.Time
	encodeNS *atomic.Int64
}

func (w *wideResponse) WriteHeader(status int) {
	w.ResponseWriter.WriteHeader(status)
	w.start = time.Now()
}
func (w *wideResponse) Write(data []byte) (int, error) {
	if !w.start.IsZero() {
		w.encodeNS.Add(time.Since(w.start).Nanoseconds())
		w.start = time.Time{}
	}
	return w.ResponseWriter.Write(data)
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
	repo := &wideRepository{RecordRepository: db.Records(data.repo.snapshot)}
	var encodeNS atomic.Int64
	handler := v1.NewRecordRouter(db.Accounts(), &recordhttp.Handler{Repository: repo, Snapshot: data.repo.snapshot})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		handler.ServeHTTP(&wideResponse{ResponseWriter: w, encodeNS: &encodeNS}, req)
	}))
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
		repo.queryNS.Store(0)
		encodeNS.Store(0)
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
				if data.anchor != "" && (row.Values["groupLabel"] != "Sales" || row.Values["stored"] != fmt.Sprint(2*(scenario.first+i)) || row.Values["memberCount"] != "1" || len(row.Values["members"].([]any)) != 1 || len(row.Values["contacts"].([]any)) != 1) {
					t.Fatalf("incorrect computed projection: %v", row.Values)
				}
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
		t.Logf("%s n=%d sql/op=%.1f pgx=%s links=%s repository=%s serverEncode=%s jsonDecode=%s jsonEncode=%s ttfb=%s http50=%s http95=%s bodyB=%d allocB=%d allocs=%d rssKiB=%s",
			phase.name, n, float64(trace.queries.Load())/float64(n),
			avg(time.Duration(trace.pgxNS.Load())), avg(time.Duration(trace.linksNS.Load())),
			avg(time.Duration(repo.queryNS.Load())), avg(time.Duration(encodeNS.Load())), avg(decode), avg(encode), avg(ttfb), times[(n-1)/2], times[(95*n-1)/100],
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
