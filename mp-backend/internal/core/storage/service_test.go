package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"mpcrm/internal/core/jobs"
)

// The database and the remote service are the two external dependencies. The
// tests exercise the real staging, hashing, copy selection and retry decisions.
type memoryStore struct {
	mu                         sync.Mutex
	firstFailure, warningLease time.Time
	warned                     bool

	Repository
	assignment Assignment
	file       File
	dirs       map[string]string
	job        *Repair
	next       time.Time
	now        time.Time
	commitErr  error
}

func (r *memoryStore) GetAssignment(_ context.Context, p string) (Assignment, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	a := r.assignment
	a.Purpose = p
	return a, nil
}
func (r *memoryStore) GetConnection(_ context.Context, id string) (Connection, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	path, ok := r.dirs[id]
	if !ok {
		return Connection{}, ErrNotFound
	}
	return Connection{ID: id, Type: "local", Config: Config{Type: "local", Root: path}}, nil
}
func (r *memoryStore) CommitFile(_ context.Context, f File) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.commitErr != nil {
		return false, r.commitErr
	}
	r.file = f
	if !f.PrimaryReady {
		r.missing(f.PrimaryID)
	} else if f.ReplicaID != "" && !f.ReplicaReady {
		r.missing(f.ReplicaID)
	}
	return r.job != nil, nil
}
func (r *memoryStore) GetFile(_ context.Context, id string) (File, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if id != r.file.ID {
		return File{}, ErrNotFound
	}
	return r.file, nil
}
func (r *memoryStore) missing(id string) {
	r.job = &Repair{File: r.file, TargetID: id}
	r.firstFailure = r.now
	r.warned = false
	r.next = r.now
}
func (r *memoryStore) MarkMissing(_ context.Context, _ string, id string, _ string) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.job != nil && r.job.TargetID == id {
		return false, nil
	}
	if id == r.file.PrimaryID {
		r.file.PrimaryReady = false
	} else {
		r.file.ReplicaReady = false
	}
	r.missing(id)
	return true, nil
}
func (r *memoryStore) RepairForJob(_ context.Context, _ string) (Repair, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.job == nil {
		return Repair{}, ErrNotFound
	}
	return *r.job, nil
}
func (r *memoryStore) CompleteJobRepair(_ context.Context, _ jobs.Job, j Repair) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	if j.TargetID == r.file.PrimaryID {
		r.file.PrimaryReady = true
	} else {
		r.file.ReplicaReady = true
	}
	r.job = nil
	return nil
}
func (r *memoryStore) ClaimWarning(_ context.Context, now time.Time, lease time.Duration) (Warning, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.job == nil || r.warned || now.Before(r.firstFailure.Add(time.Hour)) || now.Before(r.warningLease) {
		return Warning{}, ErrNotFound
	}
	r.warningLease = now.Add(lease)
	return Warning{Purpose: r.job.File.Purpose, TargetID: r.job.TargetID, Token: r.warningLease.String(), FirstFailure: r.firstFailure}, nil
}
func (r *memoryStore) AcknowledgeWarning(_ context.Context, w Warning) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.job == nil || w.Token != r.warningLease.String() {
		return ErrLeaseLost
	}
	r.warned = true
	return nil
}

func (r *memoryStore) RepairStatus(_ context.Context, p, id string) (int64, bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.job != nil && r.job.TargetID == id && r.job.File.Purpose == p {
		return 1, r.warned, nil
	}
	return 0, false, nil
}

type diskDriver struct {
	mu      sync.Mutex
	down    map[string]bool
	probes  []string
	entered chan string
	release chan struct{}
}

func (d *diskDriver) Probe(_ context.Context, c Config) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.probes = append(d.probes, c.Root)
	if d.down[c.Root] {
		return errors.New("secret adapter error")
	}
	return nil
}
func (d *diskDriver) Put(ctx context.Context, c Config, key, src string, limit int64) error {
	if d.entered != nil {
		select {
		case d.entered <- c.Root:
		case <-ctx.Done():
			return ctx.Err()
		}
		select {
		case <-d.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if err := d.Probe(ctx, c); err != nil {
		return err
	}
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	if int64(len(data)) != limit {
		return errors.New("wrong staged byte limit")
	}
	path := filepath.Join(c.Root, key)
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}
func (d *diskDriver) Get(ctx context.Context, c Config, key, dst string, limit int64) (string, error) {
	if err := d.Probe(ctx, c); err != nil {
		return "", err
	}
	data, err := os.ReadFile(filepath.Join(c.Root, key))
	if err != nil {
		return "", err
	}
	if int64(len(data)) > limit {
		return "", ErrTooLarge
	}
	return fmt.Sprintf("%x", sha256.Sum256(data)), os.WriteFile(dst, data, 0600)
}
func fixture(t *testing.T) (*Service, *memoryStore, *diskDriver, *bytes.Buffer) {
	t.Helper()
	r := &memoryStore{assignment: Assignment{Purpose: "files", PrimaryID: "p", ReplicaID: "r"}, dirs: map[string]string{"p": t.TempDir(), "r": t.TempDir()}, now: time.Unix(100000, 0).UTC()}
	d := &diskDriver{down: map[string]bool{}}
	buf := new(bytes.Buffer)
	s := NewService(r, d, log.New(buf, "", 0))
	s.now = func() time.Time { return r.now }
	return s, r, d, buf
}

func TestProbeConnectionTargetsUnusedDestinationAndReportsRecovery(t *testing.T) {
	s, store, driver, logs := fixture(t)
	root := t.TempDir()
	store.dirs["unused"] = root
	driver.down[root] = true
	if up, err := s.ProbeConnection(t.Context(), "unused"); err != nil || up {
		t.Fatal("provider failure", up, err)
	}
	delete(driver.down, root)
	if up, err := s.ProbeConnection(t.Context(), "unused"); err != nil || !up {
		t.Fatal("recovered connection", up, err)
	}
	if _, err := s.ProbeConnection(t.Context(), "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatal("missing connection", err)
	}
	if len(driver.probes) != 2 || driver.probes[0] != root || driver.probes[1] != root {
		t.Fatal("unexpected probes", driver.probes)
	}
	if strings.Contains(logs.String(), "secret") {
		t.Fatal("provider error leaked")
	}
}

func TestUploadLimitAppliesToNewFilesOnly(t *testing.T) {
	s, _, _, _ := fixture(t)
	if s.UploadLimit() != 200<<20 {
		t.Fatalf("default %d", s.UploadLimit())
	}
	s = s.WithUploadLimit(3)
	if _, err := s.Upload(t.Context(), "files", strings.NewReader("abcd")); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversized stream accepted: %v", err)
	}
	f, err := s.Upload(t.Context(), "files", strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	_, body, err := s.WithUploadLimit(1).Download(t.Context(), "files", f.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer body.Close()
	got, err := io.ReadAll(body)
	if err != nil || string(got) != "abc" {
		t.Fatalf("old file: %q, %v", got, err)
	}
}

func TestUploadPreparedRegistersBothDestinationsBeforeWrites(t *testing.T) {
	s, r, _, _ := fixture(t)
	ctx := t.Context()
	calls := 0
	var pending File
	reserve := func(_ context.Context, f File) error {
		calls++
		pending = f
		if f.ID == "" || f.Size != 3 || f.PrimaryID != "p" || f.ReplicaID != "r" || f.PrimaryReady || f.ReplicaReady || f.SHA256 != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
			t.Fatal(f)
		}
		for _, dir := range r.dirs {
			if _, err := os.Stat(filepath.Join(dir, f.Purpose, f.ID)); !os.IsNotExist(err) {
				t.Fatalf("write before reservation: %v", err)
			}
		}
		return ErrConflict
	}
	if _, err := s.WithUploadLimit(2).UploadPrepared(ctx, Files, strings.NewReader("abc"), reserve); !errors.Is(err, ErrTooLarge) || calls != 0 {
		t.Fatal(err, calls)
	}
	if _, err := s.UploadPrepared(ctx, Files, strings.NewReader("abc"), reserve); !errors.Is(err, ErrConflict) || calls != 1 || r.file.ID != "" {
		t.Fatal(err, calls, r.file)
	}
	for _, dir := range r.dirs {
		if _, err := os.Stat(filepath.Join(dir, Files, pending.ID)); !os.IsNotExist(err) {
			t.Fatal("write after rejected reservation", err)
		}
	}
}

func TestUploadOutcomes(t *testing.T) {
	for _, tt := range []struct {
		name                                          string
		primary, replica, replicated, commitFails, ok bool
	}{
		{"two saved", true, true, true, false, true}, {"primary only", true, false, true, false, true}, {"replica only", false, true, true, false, true}, {"neither", false, false, true, false, false}, {"local only", true, false, false, false, true}, {"local down", false, false, false, false, false}, {"database down", true, true, true, true, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s, r, d, logs := fixture(t)
			if !tt.replicated {
				r.assignment.ReplicaID = ""
			}
			d.down[r.dirs["p"]] = !tt.primary
			d.down[r.dirs["r"]] = !tt.replica
			if tt.commitFails {
				r.commitErr = errors.New("private db password")
			}
			f, err := s.Upload(t.Context(), "files", strings.NewReader("abc"))
			if (err == nil) != tt.ok {
				t.Fatalf("upload %+v: %v", f, err)
			}
			if !tt.ok {
				if r.file.ID != "" {
					t.Fatal("published an inaccessible file")
				}
				return
			}
			if f.SHA256 != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" || f.Size != 3 || f.PrimaryReady != tt.primary || f.ReplicaReady != tt.replica {
				t.Fatalf("wrong metadata %+v", f)
			}
			needsRepair := tt.replicated && (!tt.primary || !tt.replica)
			if (r.job != nil) != needsRepair || strings.Contains(logs.String(), "secret") {
				t.Fatalf("repair %+v, logs %s", r.job, logs)
			}
			if needsRepair && logs.Len() == 0 {
				t.Fatal("first failed transfer was silent")
			}
			for id, ok := range map[string]bool{"p": tt.primary, "r": tt.replica} {
				if ok {
					b, err := os.ReadFile(filepath.Join(r.dirs[id], "files", f.ID))
					if err != nil || string(b) != "abc" {
						t.Fatalf("%s copy: %q, %v", id, b, err)
					}
				}
			}
		})
	}
}
func TestUploadStartsBothDestinationsConcurrently(t *testing.T) {
	s, _, d, _ := fixture(t)
	d.entered = make(chan string, 2)
	d.release = make(chan struct{})
	done := make(chan error, 1)
	go func() { _, err := s.Upload(t.Context(), "files", strings.NewReader("abc")); done <- err }()
	defer func() {
		close(d.release)
		if err := <-done; err != nil {
			t.Errorf("upload: %v", err)
		}
	}()
	select {
	case <-d.entered:
	case <-time.After(time.Second):
		t.Fatal("first write never started")
	}
	select {
	case <-d.entered:
	case <-time.After(time.Second):
		t.Fatal("second write waited for first")
	}
}
func TestDownloadVerifiesBeforeServingAndRemembersAssignment(t *testing.T) {
	s, r, _, _ := fixture(t)
	f, err := s.Upload(t.Context(), "files", strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	r.assignment.PrimaryID = "replacement"
	r.assignment.ReplicaID = ""
	if _, body, err := s.Download(t.Context(), "backups", f.ID); !errors.Is(err, ErrNotFound) || body != nil {
		t.Fatalf("cross-purpose read: %v", err)
	}
	if err = os.WriteFile(filepath.Join(r.dirs["p"], "files", f.ID), []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	_, body, err := s.Download(t.Context(), "files", f.ID)
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(body)
	if err != nil || string(b) != "abc" {
		t.Fatalf("read %q: %v", b, err)
	}
	if err = body.Close(); err != nil {
		t.Fatal(err)
	}
	if r.job == nil || r.job.TargetID != "p" {
		t.Fatal("did not enqueue corrupt primary")
	}
	if err = os.WriteFile(filepath.Join(r.dirs["r"], "files", f.ID), []byte("long"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, body, err = s.Download(t.Context(), "files", f.ID); body != nil || !errors.Is(err, ErrUnavailable) {
		t.Fatalf("served corrupt copies: %v", err)
	}
}
func TestWorkerWarnsOnceAndRepairsAfterRestart(t *testing.T) {
	s, r, d, logs := fixture(t)
	d.down[r.dirs["p"]] = true
	f, err := s.Upload(t.Context(), "files", strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	logs.Reset()
	for _, elapsed := range []time.Duration{59 * time.Minute, time.Hour, 2 * time.Hour} {
		r.now = time.Unix(100000, 0).UTC().Add(elapsed)
		if err = s.scanWarnings(t.Context()); err != nil {
			t.Fatal(err)
		}
		if r.job == nil || r.warned != (elapsed >= time.Hour) {
			t.Fatalf("at %s: %+v", elapsed, r.job)
		}
	}
	if strings.Count(logs.String(), "administrator") != 1 || strings.Contains(logs.String(), "secret") {
		t.Fatalf("logs %q", logs)
	}
	s = NewService(r, d, log.New(logs, "", 0)).WithUploadLimit(1)
	s.now = func() time.Time { return r.now }
	r.now = r.now.Add(time.Hour)
	d.down[r.dirs["p"]] = false
	if _, err = s.RepairJob(t.Context(), jobs.Job{ID: "test"}); err != nil {
		t.Fatal(err)
	}
	if r.job != nil || !r.file.PrimaryReady {
		t.Fatal("repair did not survive service restart")
	}
	b, err := os.ReadFile(filepath.Join(r.dirs["p"], "files", f.ID))
	if err != nil || string(b) != "abc" {
		t.Fatalf("restored copy: %q, %v", b, err)
	}
}

func TestStageUploadEnforcesLimitAndRemovesRejectedFile(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	p, _, n, err := stageUpload(t.Context(), strings.NewReader("1234"), 4)
	if err != nil || n != 4 {
		t.Fatalf("exact boundary: %d %v", n, err)
	}
	info, err := os.Stat(p)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("unsafe staging file: %v %v", info, err)
	}
	if err = os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err = stageUpload(t.Context(), strings.NewReader("12345"), 4); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversize: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("leaked staging files: %v %v", entries, err)
	}
}
func TestInvalidPurposeDoesNotWriteOrRead(t *testing.T) {
	s, r, _, _ := fixture(t)
	if _, err := s.Upload(t.Context(), "../files", strings.NewReader("x")); !errors.Is(err, ErrInvalid) || r.file.ID != "" {
		t.Fatalf("unsafe upload: %v", err)
	}
	if _, body, err := s.Download(t.Context(), "files", "../local"); body != nil || !errors.Is(err, ErrInvalid) {
		t.Fatalf("unsafe read: %v", err)
	}
}
func TestStatusReportsLiveAndPersistentHealthForSelectedPurposes(t *testing.T) {
	s, r, d, _ := fixture(t)
	d.down[r.dirs["r"]] = true
	if _, err := s.Upload(t.Context(), "files", strings.NewReader("abc")); err != nil {
		t.Fatal(err)
	}
	items, err := s.Status(t.Context(), "files")
	if err != nil || len(items) != 1 {
		t.Fatalf("filtered status %v: %v", items, err)
	}
	i := items[0]
	if i.Purpose != "files" || i.Primary.Health != "healthy" || i.Replica == nil || i.Replica.Health != "unavailable" || i.Replica.PendingCopies != 1 || i.Replica.Reachable {
		t.Fatalf("bad status: %+v %+v", i, i.Replica)
	}
	d.down[r.dirs["r"]] = false
	items, err = s.Status(t.Context(), "files")
	if err != nil || items[0].Replica.Health != "degraded" {
		t.Fatalf("pending status: %+v, %v", items, err)
	}
	r.warned = true
	items, err = s.Status(t.Context(), "files")
	if err != nil || items[0].Replica.Health != "unavailable" || !items[0].Replica.Reachable {
		t.Fatalf("prolonged pending status: %+v, %v", items, err)
	}
	r.assignment.ReplicaID = ""
	items, err = s.Status(t.Context(), "")
	if err != nil || len(items) != 3 || items[0].Replica != nil {
		t.Fatalf("all-purpose status: %+v, %v", items, err)
	}
}

func TestCancelledRepairExitsWithoutCompletingJob(t *testing.T) {
	s, r, d, _ := fixture(t)
	d.down[r.dirs["r"]] = true
	if _, err := s.Upload(t.Context(), "files", strings.NewReader("abc")); err != nil {
		t.Fatal(err)
	}
	d.down[r.dirs["r"]] = false
	d.entered = make(chan string, 1)
	d.release = make(chan struct{})
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); s.RepairJob(ctx, jobs.Job{ID: "test"}) }()
	select {
	case <-d.entered:
	case <-time.After(time.Second):
		t.Fatal("repair did not start")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("worker blocked shutdown")
	}
	if r.job == nil || r.file.ReplicaReady {
		t.Fatal("incomplete repair was acknowledged")
	}
}
func TestWorkerRecoversOnlyCopyAfterTransientReadFailure(t *testing.T) {
	s, r, d, _ := fixture(t)
	r.assignment.ReplicaID = ""
	f, err := s.Upload(t.Context(), "files", strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	d.down[r.dirs["p"]] = true
	if _, body, err := s.Download(t.Context(), "files", f.ID); body != nil || !errors.Is(err, ErrUnavailable) {
		t.Fatalf("unexpected result %v", err)
	}
	d.down[r.dirs["p"]] = false
	if _, err = s.RepairJob(t.Context(), jobs.Job{ID: "test"}); err != nil || r.job != nil || !r.file.PrimaryReady {
		t.Fatalf("transient error did not clear: %v", err)
	}
}

type concurrentLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *concurrentLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}
func (l *concurrentLog) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.buf.String() }

func TestMonitorWarnsAtOneHourWhileRepairQueueIsBlocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, r, d, _ := fixture(t)
		logs := new(concurrentLog)
		s.log = log.New(logs, "", 0)
		r.now = time.Now()
		s.now = time.Now
		d.down[r.dirs["r"]] = true
		if _, err := s.Upload(t.Context(), "files", strings.NewReader("x")); err != nil {
			t.Fatal(err)
		}
		// The independent monitor runs even when no repair is dispatched.
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() { defer close(done); s.MonitorWarnings(ctx) }()
		defer func() { cancel(); <-done }()
		synctest.Wait()
		time.Sleep(time.Hour - time.Second)
		synctest.Wait()
		if strings.Contains(logs.String(), "administrator") {
			t.Fatal("warned before first hour")
		}
		time.Sleep(time.Second + time.Minute)
		synctest.Wait()
		if strings.Count(logs.String(), "administrator") != 1 {
			t.Fatalf("blocked transfer suppressed warning: %s", logs)
		}
		time.Sleep(time.Hour)
		synctest.Wait()
		if strings.Count(logs.String(), "administrator") != 1 {
			t.Fatal("already acknowledged warning repeated")
		}
	})
}

// A warning must remain deliverable if the log destination fails or a process
// stops between the log write and the database acknowledgement.
type failureWriter struct{}

func (failureWriter) Write([]byte) (int, error) { return 0, errors.New("write failed") }
func TestUndeliveredWarningCanBeClaimedAfterRestart(t *testing.T) {
	s, r, d, logs := fixture(t)
	d.down[r.dirs["r"]] = true
	if _, err := s.Upload(t.Context(), "files", strings.NewReader("x")); err != nil {
		t.Fatal(err)
	}
	r.now = r.now.Add(time.Hour)
	s.log = log.New(failureWriter{}, "", 0)
	if err := s.scanWarnings(t.Context()); err == nil || r.warned {
		t.Fatal("acknowledged undelivered warning")
	}
	r.now = r.now.Add(time.Minute)
	restarted := NewService(r, d, log.New(logs, "", 0))
	restarted.now = func() time.Time { return r.now }
	if err := restarted.scanWarnings(t.Context()); err != nil || !r.warned || strings.Count(logs.String(), "administrator") != 1 {
		t.Fatalf("warning not redelivered: %s, %v", logs, err)
	}
}

type unacknowledgedWarning struct{ *memoryStore }

func (unacknowledgedWarning) AcknowledgeWarning(context.Context, Warning) error {
	return errors.New("database disconnected before acknowledgement")
}

func TestUnacknowledgedLogCanRepeatAfterProcessLoss(t *testing.T) {
	s, r, d, logs := fixture(t)
	d.down[r.dirs["r"]] = true
	if _, err := s.Upload(t.Context(), "files", strings.NewReader("x")); err != nil {
		t.Fatal(err)
	}
	r.now = r.now.Add(time.Hour)
	s.repo = unacknowledgedWarning{r}
	if err := s.scanWarnings(t.Context()); err == nil || r.warned || strings.Count(logs.String(), "administrator") != 1 {
		t.Fatal("warning was not written before database acknowledgement")
	}
	restarted := NewService(r, d, log.New(logs, "", 0))
	restarted.now = func() time.Time { return r.now }
	r.now = r.now.Add(time.Minute)
	if err := restarted.scanWarnings(t.Context()); err != nil || !r.warned || strings.Count(logs.String(), "administrator") != 2 {
		t.Fatalf("warning was lost after restart: %v", err)
	}
}

type slowCopies struct {
	Driver
	stalledRoot string
}

func (d slowCopies) Put(ctx context.Context, c Config, key, src string, limit int64) error {
	if c.Root == d.stalledRoot {
		<-ctx.Done()
		return ctx.Err()
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(45 * time.Second):
		return d.Driver.Put(ctx, c, key, src, limit)
	}
}
func TestSlowSuccessfulWriteSurvivesStalledReplica(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, r, d, _ := fixture(t)
		s.driver = slowCopies{d, r.dirs["r"]}
		start := time.Now()
		f, err := s.Upload(t.Context(), "files", strings.NewReader("x"))
		if err != nil || !f.PrimaryReady || f.ReplicaReady || r.job == nil || r.job.TargetID != "r" {
			t.Fatalf("slow primary lost: %+v %v", f, err)
		}
		if elapsed := time.Since(start); elapsed != 5*time.Minute {
			t.Fatalf("stalled destination took %s", elapsed)
		}
	})
}
