package bulk

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"os"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

const MaxStreamBytes = 100 << 20

var ErrTooLarge = errors.New("bulk import exceeds the input limit")

// InputPages reads the next validated JSON array from a private spool. The
// bytes remain valid until the next call. io.EOF terminates the stream.
type InputPages func() (json.RawMessage, error)

type streamInput struct {
	Revision        string `json:"revision,omitempty"`
	SkipAutomations bool   `json:"skipAutomations,omitempty"`
	Object          string `json:"object"`
	Batch           int    `json:"batchSize"`
	Input           string `json:"input"`
	Digest          string `json:"sha256"`
	Rows            int    `json:"rows"`
	Pages           int    `json:"pages"`
}

// SubmitStream validates one NDJSON row at a time without reserving a database
// connection for the browser. Only a completely received, valid input is queued.
func (s *Service) SubmitStream(ctx context.Context, p access.Principal, object string, batch int, key string, input io.Reader) (jobs.Job, error) {
	if batch == 0 {
		batch = records.DefaultPageSize
	}
	if !metadata.ValidObjectKey(object) || batch < 1 || batch > records.MaxRequestRecords || input == nil || (key != "" && !records.ValidReplayKey(key)) {
		return jobs.Job{}, jobs.ErrInvalid
	}
	if err := s.authorize(ctx, p, ImportKind, object); err != nil {
		return jobs.Job{}, err
	}
	select {
	case s.ingesting <- struct{}{}:
		defer func() { <-s.ingesting }()
	case <-ctx.Done():
		return jobs.Job{}, ctx.Err()
	}
	file, err := os.CreateTemp("", "mpcrm-import-*")
	if err != nil {
		return jobs.Job{}, err
	}
	// Unix removes the directory entry immediately, including for a crashed
	// process. Platforms without unlink-on-open erase the private file on close.
	if err = os.Remove(file.Name()); err != nil {
		defer os.Remove(file.Name())
	}
	defer file.Close()
	info := streamInput{Input: "ndjson", Object: object, Batch: batch}
	if err = spoolInput(ctx, input, file, &info, MaxStreamBytes); err != nil {
		return jobs.Job{}, err
	}
	return s.stageSpool(ctx, p, key, file, info, nil)
}

func (s *Service) stageSpool(ctx context.Context, p access.Principal, key string, file *os.File, info streamInput, publish func(SheetJob) (jobs.Job, error)) (jobs.Job, error) {
	payload, err := json.Marshal(info)
	if err != nil {
		return jobs.Job{}, err
	}
	req := jobs.Request{Group: Group, Kind: ImportKind, SubjectID: p.SubjectID, DedupKey: key, Payload: payload}
	// Concurrent identical submissions may initially serialize against the prior
	// reservation. The complete local spool can be replayed without client I/O.
	for attempt := 0; ; attempt++ {
		if _, err = file.Seek(0, io.SeekStart); err != nil {
			return jobs.Job{}, err
		}
		scan := bufio.NewScanner(file)
		scan.Buffer(make([]byte, 64<<10), MaxBytes+2)
		read := func() (json.RawMessage, error) {
			if scan.Scan() {
				return scan.Bytes(), nil
			}
			if err := scan.Err(); err != nil {
				return nil, err
			}
			return nil, io.EOF
		}
		if publish != nil {
			// The metadata publisher owns the transaction and its recovery.
			return publish(SheetJob{Object: info.Object, Request: req, PageCount: info.Pages, Next: read})
		}
		j, err := s.repo.StageBulkImport(ctx, p, info.Object, req, info.Pages, read)
		if !errors.Is(err, records.ErrConflict) || attempt >= 3 {
			return j, err
		}
	}
}

type spool struct {
	out    *bufio.Writer
	page   bytes.Buffer
	rows   int
	stored int64
	hash   hash.Hash
	info   *streamInput
	limit  int64
}

func (s *spool) flush() error {
	if s.rows == 0 {
		return nil
	}
	s.page.WriteByte(']')
	s.page.WriteByte('\n')
	s.stored += int64(s.page.Len())
	if s.stored > s.limit {
		return ErrTooLarge
	}
	if _, err := s.out.Write(s.page.Bytes()); err != nil {
		return err
	}
	s.info.Pages++
	s.page.Reset()
	s.rows = 0
	return nil
}
func (s *spool) add(values map[string]any) error {
	raw, err := json.Marshal(values)
	if err != nil {
		return jobs.ErrInvalid
	}
	if len(raw)+2 > MaxBytes {
		return ErrTooLarge
	}
	if s.rows > 0 && (s.rows == s.info.Batch || s.page.Len()+len(raw)+2 > MaxBytes) {
		if err := s.flush(); err != nil {
			return err
		}
	}
	if s.rows == 0 {
		s.page.WriteByte('[')
	} else {
		s.page.WriteByte(',')
	}
	s.page.Write(raw)
	s.hash.Write(raw)
	s.hash.Write([]byte{'\n'})
	s.rows++
	s.info.Rows++
	return nil
}
func spoolInput(ctx context.Context, input io.Reader, out io.Writer, info *streamInput, limit int64) error {
	limited := &io.LimitedReader{R: input, N: limit + 1}
	scan := bufio.NewScanner(limited)
	scan.Buffer(make([]byte, 64<<10), MaxBytes+2)
	s := spool{out: bufio.NewWriter(out), info: info, limit: limit, hash: sha256.New()}
	for scan.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		if limited.N == 0 || len(scan.Bytes()) > MaxBytes {
			return ErrTooLarge
		}
		row, err := jsonutil.ParseObject(scan.Bytes())
		if err != nil || len(row) != 1 {
			return jobs.ErrInvalid
		}
		values, ok := row["values"].(map[string]any)
		if !ok {
			return jobs.ErrInvalid
		}
		if err = s.add(values); err != nil {
			return err
		}
	}
	if limited.N == 0 || errors.Is(scan.Err(), bufio.ErrTooLong) {
		return ErrTooLarge
	}
	if err := scan.Err(); err != nil {
		return err
	}
	if info.Rows == 0 {
		return jobs.ErrInvalid
	}
	if err := s.flush(); err != nil {
		return err
	}
	info.Digest = hex.EncodeToString(s.hash.Sum(nil))
	return s.out.Flush()
}

func parseStream(raw json.RawMessage) (request, bool) {
	// Public submission never accepts this private variant. Pages are resolved
	// exclusively by the owning job ID and subject from the durable queue.
	var q request
	if len(raw) > 1024 {
		return q, false
	}
	var info streamInput
	if json.Unmarshal(raw, &info) != nil || (info.Input != "ndjson" && (info.Input != "sheet" || len(info.Revision) != 64)) || !metadata.ValidObjectKey(info.Object) || info.Batch < 1 || info.Batch > records.MaxRequestRecords || info.Rows < 1 || info.Rows > MaxStreamBytes || info.Pages < 1 || info.Pages > info.Rows || info.Rows > info.Pages*info.Batch || len(info.Digest) != 64 {
		return q, false
	}
	if _, err := hex.DecodeString(info.Digest); err != nil {
		return q, false
	}
	return request{object: info.Object, batch: info.Batch, stream: &info}, true
}
func (s *Service) importStream(ctx context.Context, p access.Principal, j jobs.Job, q request, ck cursor) (jobs.Step, error) {
	if ck.Page < 0 || ck.Page >= q.stream.Pages || ck.Index < ck.Page || ck.Index >= q.stream.Rows || ck.Index > ck.Page*q.batch {
		return jobs.Step{}, jobs.ErrPermanent
	}
	raw, err := s.repo.BulkImportPage(ctx, p, q.object, j, ck.Page)
	if err != nil {
		return jobs.Step{}, classify(err)
	}
	if len(raw) > MaxBytes {
		return jobs.Step{}, jobs.ErrPermanent
	}
	doc, err := jsonutil.ParseValue(raw)
	if err != nil {
		return jobs.Step{}, jobs.ErrPermanent
	}
	values, ok := doc.([]any)
	if !ok || len(values) == 0 || len(values) > q.batch {
		return jobs.Step{}, jobs.ErrPermanent
	}
	rows := make([]map[string]any, 0, len(values))
	for _, v := range values {
		row, ok := v.(map[string]any)
		if !ok {
			return jobs.Step{}, jobs.ErrPermanent
		}
		rows = append(rows, row)
	}
	end := ck.Index + len(rows)
	done := ck.Page+1 == q.stream.Pages
	if end > q.stream.Rows || done != (end == q.stream.Rows) {
		return jobs.Step{}, jobs.ErrPermanent
	}
	ck.Page++
	return s.commitImportPage(ctx, p, j, q.object, ck, rows, done)
}

// SheetPolicy is only used on durable private job envelopes.
func SheetPolicy(raw json.RawMessage) (string, bool) {
	if q, ok := parseStream(raw); ok && q.stream.Input == "sheet" {
		return q.stream.Revision, q.stream.SkipAutomations
	}
	return "", false
}
