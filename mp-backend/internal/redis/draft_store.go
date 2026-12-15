package redis

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type DraftStore struct {
	client goredis.UniversalClient
	prefix string
}

var _ drafts.Store = (*DraftStore)(nil)

// The namespace must identify the installation across daemon restarts. Session
// cache generations deliberately have a different lifetime.
func NewDraftStore(c goredis.UniversalClient, namespace string) *DraftStore {
	s := &DraftStore{client: c}
	if namespace != "" {
		s.prefix = "mpcrm:drafts:v1:" + url.QueryEscape(namespace) + ":"
	}
	return s
}
func (s *DraftStore) group(o drafts.Owner) string { return s.prefix + "{" + o.Scope() + "}:" }
func (s *DraftStore) key(o drafts.Owner, ref records.Ref) string {
	return s.recordKey(o.Scope(), ref)
}
func (s *DraftStore) recordKey(scope string, ref records.Ref) string {
	return s.prefix + "{" + scope + "}:record:" + ref.Object + ":" + ref.ID
}

// DraftExpiry never refreshes the form. A background allocator must not
// extend reservations indefinitely, or recycle them during an outage.
func (s *DraftStore) DraftExpiry(ctx context.Context, scope string, ref records.Ref) (time.Time, error) {
	if s == nil || s.client == nil || s.prefix == "" {
		return time.Time{}, records.ErrUnavailable
	}
	if len(scope) != sha256.Size*2 || !records.ValidID(ref.ID) || !metadata.ValidObjectKey(ref.Object) {
		return time.Time{}, records.ErrInvalid
	}
	if _, err := hex.DecodeString(scope); err != nil {
		return time.Time{}, records.ErrInvalid
	}
	deadline, err := s.client.Do(ctx, "PEXPIRETIME", s.recordKey(scope, ref)).Int64()
	if err != nil || deadline == -1 {
		return time.Time{}, records.ErrUnavailable
	}
	if deadline == -2 {
		return time.Time{}, nil
	}
	if deadline <= 0 {
		return time.Time{}, records.ErrUnavailable
	}
	return time.UnixMilli(deadline).UTC(), nil
}
func (s *DraftStore) allocation(o drafts.Owner, mark string) string {
	return s.group(o) + "open:" + mark
}

func (s *DraftStore) check(o drafts.Owner, object string) error {
	if o.Scope() == "" {
		return records.ErrForbidden
	}
	if !metadata.ValidObjectKey(object) {
		return records.ErrInvalid
	}
	if s == nil || s.client == nil || s.prefix == "" {
		return records.ErrUnavailable
	}
	return nil
}

// Allocation receipts survive discard/commit until expiry. A matching Open
// returns its original identity without recreating a discarded record.
var allocateScript = goredis.NewScript(`
if KEYS[2] and redis.call('EXISTS',KEYS[2])==1 then
  if redis.call('HGET',KEYS[2],'object')~=ARGV[1] then return {4} end
  return {1,redis.call('HGET',KEYS[2],'id'),redis.call('PEXPIRETIME',KEYS[2])}
end
if redis.call('EXISTS',KEYS[1])==1 then return {5} end
redis.call('HSET',KEYS[1],'body',ARGV[3],'rev','1','token','','allocation',ARGV[5])
redis.call('PEXPIRE',KEYS[1],ARGV[4])
local deadline=redis.call('PEXPIRETIME',KEYS[1])
if KEYS[2] then
  redis.call('HSET',KEYS[2],'object',ARGV[1],'id',ARGV[2])
  redis.call('PEXPIREAT',KEYS[2],deadline)
end
return {1,ARGV[2],deadline}
`)

func (s *DraftStore) Allocate(ctx context.Context, o drafts.Owner, object, key string) (drafts.Snapshot, error) {
	if e := s.check(o, object); e != nil {
		return drafts.Snapshot{}, e
	}
	if key != "" && !records.ValidReplayKey(key) {
		return drafts.Snapshot{}, records.ErrInvalid
	}
	id := records.NewID()
	state := drafts.Snapshot{ID: id, Revision: 1, Root: records.Node{ID: id, Object: object, Values: map[string]any{}}}
	raw, e := json.Marshal(state)
	if e != nil {
		return drafts.Snapshot{}, records.ErrInvalid
	}
	keys := []string{s.key(o, records.Ref{Object: object, ID: id})}
	var mark string
	if key != "" {
		h := sha256.Sum256([]byte(key))
		mark = hex.EncodeToString(h[:])
		keys = append(keys, s.allocation(o, mark))
	}
	out, e := result(ctx, allocateScript.Run(ctx, s.client, keys, object, id, raw, drafts.TTL.Milliseconds(), mark))
	if e != nil {
		return drafts.Snapshot{}, e
	}
	if len(out) != 2 {
		return drafts.Snapshot{}, records.ErrUnavailable
	}
	allocated, ok := out[0].(string)
	deadline, okTime := out[1].(int64)
	if !ok || !records.ValidID(allocated) || !okTime || deadline <= 0 {
		return drafts.Snapshot{}, records.ErrUnavailable
	}
	state.ID = allocated
	state.Root.ID = allocated
	state.ExpiresAt = time.UnixMilli(deadline).UTC()
	return state, nil
}

// All participating keys are explicitly passed to Lua and share the owner's
// cluster hash tag. The record's allocation digest is immutable. No script
// interprets user-provided JSON or converts its numbers.
var stateScript = goredis.NewScript(`
if redis.call('EXISTS',KEYS[1])==0 then return {0} end
if redis.call('HGET',KEYS[1],'allocation')~=ARGV[6] then return {6} end
local op=ARGV[1]
local rev=redis.call('HGET',KEYS[1],'rev')
local token=redis.call('HGET',KEYS[1],'token')
if not rev or not token then return {6} end
if ARGV[2]~='' and ARGV[2]~=rev then return {2} end
if (op=='patch' or op=='discard') and token~='' then return {3} end
if op=='check' or op=='commit' or op=='rollback' then
  if token=='' or token~=ARGV[3] then return {3} end
end
if op=='discard' or op=='commit' then redis.call('DEL',KEYS[1]);return {1} end
if op=='patch' then
  redis.call('HSET',KEYS[1],'body',ARGV[4],'rev',ARGV[7])
elseif op=='freeze' then
  redis.call('HSET',KEYS[1],'token',ARGV[3])
elseif op=='rollback' then
  redis.call('HSET',KEYS[1],'token','')
end
redis.call('PEXPIRE',KEYS[1],ARGV[5])
if KEYS[2] then redis.call('PEXPIRE',KEYS[2],ARGV[5]) end
if op=='check' or op=='rollback' or op=='patch' then return {1} end
return {1,redis.call('HGET',KEYS[1],'body'),redis.call('PEXPIRETIME',KEYS[1])}
`)

func (s *DraftStore) operate(ctx context.Context, o drafts.Owner, ref records.Ref, op string, rev int64, token string, body string) ([]any, error) {
	if e := s.check(o, ref.Object); e != nil {
		return nil, e
	}
	if !records.ValidID(ref.ID) || rev < 0 || rev > records.MaxSafeInteger || rev == 0 && op != "get" {
		return nil, records.ErrInvalid
	}
	keys := []string{s.key(o, ref)}
	mark, e := s.client.HGet(ctx, keys[0], "allocation").Result()
	if errors.Is(e, goredis.Nil) {
		return nil, records.ErrNotFound
	}
	if e != nil {
		return nil, cacheError(ctx)
	}
	if mark != "" {
		if _, e = hex.DecodeString(mark); e != nil || len(mark) != 64 {
			return nil, records.ErrUnavailable
		}
		keys = append(keys, s.allocation(o, mark))
	}
	expect := ""
	if rev != 0 {
		expect = strconv.FormatInt(rev, 10)
	}
	return result(ctx, stateScript.Run(ctx, s.client, keys, op, expect, token, body, drafts.TTL.Milliseconds(), mark, strconv.FormatInt(rev+1, 10)))
}

func cacheError(ctx context.Context) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	return records.ErrUnavailable
}
func result(ctx context.Context, cmd *goredis.Cmd) ([]any, error) {
	out, e := cmd.Slice()
	if e != nil || len(out) == 0 {
		return nil, cacheError(ctx)
	}
	code, ok := out[0].(int64)
	if !ok {
		return nil, records.ErrUnavailable
	}
	switch code {
	case 0:
		return nil, records.ErrNotFound
	case 1:
		return out[1:], nil
	case 2:
		return nil, drafts.ErrRevision
	case 3:
		return nil, drafts.ErrFrozen
	case 4:
		return nil, records.ErrReplayKeyConflict
	case 5:
		return nil, records.ErrConflict
	default:
		return nil, records.ErrUnavailable
	}
}
func unpack(ref records.Ref, out []any) (drafts.Snapshot, error) {
	if len(out) != 2 {
		return drafts.Snapshot{}, records.ErrUnavailable
	}
	raw, ok := out[0].(string)
	deadline, okTime := out[1].(int64)
	if !ok || !okTime || deadline <= 0 || len(raw) > drafts.MaxGraphBytes+1024 {
		return drafts.Snapshot{}, records.ErrUnavailable
	}
	var state drafts.Snapshot
	dec := json.NewDecoder(bytes.NewBufferString(raw))
	dec.UseNumber()
	dec.DisallowUnknownFields()
	if e := dec.Decode(&state); e != nil || state.Root.Object != ref.Object || state.Root.ID != ref.ID || state.ID != ref.ID || state.Root.Version != 0 || state.Revision < 1 || state.Revision > records.MaxSafeInteger {
		return drafts.Snapshot{}, records.ErrUnavailable
	}
	state.ExpiresAt = time.UnixMilli(deadline).UTC()
	return state, nil
}
func (s *DraftStore) Get(ctx context.Context, o drafts.Owner, ref records.Ref) (drafts.Snapshot, error) {
	out, e := s.operate(ctx, o, ref, "get", 0, "", "")
	if e != nil {
		return drafts.Snapshot{}, e
	}
	return unpack(ref, out)
}
func (s *DraftStore) CommitPatch(ctx context.Context, o drafts.Owner, p drafts.PreparedPatch) error {
	_, err := s.operate(ctx, o, p.Ref(), "patch", p.ExpectedRevision(), "", p.Body())
	return err
}

func (s *DraftStore) Discard(ctx context.Context, o drafts.Owner, ref records.Ref, rev int64) error {
	_, e := s.operate(ctx, o, ref, "discard", rev, "", "")
	return e
}

// BeginCommit must run after reserving the durable receipt. A retry takes
// over an abandoned freeze at the same revision. Only the current token can
// change that freeze; concurrent edits cannot replace the frozen contents.
func (s *DraftStore) BeginCommit(ctx context.Context, o drafts.Owner, ref records.Ref, rev int64) (drafts.Frozen, error) {
	token := rand.Text()
	out, e := s.operate(ctx, o, ref, "freeze", rev, token, "")
	if e != nil {
		return drafts.Frozen{}, e
	}
	state, e := unpack(ref, out)
	if e != nil {
		return drafts.Frozen{}, e
	}
	return drafts.Frozen{Snapshot: state, Owner: o, Token: token}, nil
}
func (s *DraftStore) CheckCommit(ctx context.Context, f drafts.Frozen) error {
	_, e := s.operate(ctx, f.Owner, records.Ref{Object: f.Root.Object, ID: f.ID}, "check", f.Revision, f.Token, "")
	return e
}
func (s *DraftStore) FinishCommit(ctx context.Context, f drafts.Frozen, outcome drafts.Outcome) error {
	op := ""
	switch outcome {
	case drafts.Committed:
		op = "commit"
	case drafts.RolledBack:
		op = "rollback"
	default:
		return records.ErrInvalid
	}
	_, e := s.operate(ctx, f.Owner, records.Ref{Object: f.Root.Object, ID: f.ID}, op, f.Revision, f.Token, "")
	return e
}
