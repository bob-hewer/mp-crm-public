package publication

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"log"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

// Repair only the candidate overlay. Persistence and acceptance still share the
// publication journal. Never derive file or member names from error messages.
func (s *sources) repair() error {
	type attempted struct {
		file   string
		digest [sha256.Size]byte
	}
	seen := map[attempted]struct{}{}
	for {
		_, err := s.candidate(Changes{})
		if err == nil {
			return nil
		}
		var file *metadata.SourceFileError
		if !errors.As(err, &file) {
			log.Print("metadata publication: source repair rejected reason=unlocated_error")
			return err
		}
		reject := func(reason string) error {
			// Do not log validator errors: they can include manually submitted values.
			log.Printf("metadata publication: source repair rejected file=%q reason=%s", file.File, reason)
			return err
		}
		if errors.Is(err, metadata.ErrUnsupportedFormat) {
			return reject("unsupported_format")
		}
		raw, exists := s.observed[file.File]
		prior, accepted := s.prior[file.File]
		if !exists {
			return reject("not_an_instance_file")
		}
		if !accepted {
			return reject("no_accepted_copy")
		}
		if overlay, ok := s.overlay[file.File]; ok {
			raw = overlay
		}
		step := attempted{file.File, sha256.Sum256(raw)}
		if _, ok := seen[step]; ok {
			return reject("no_progress")
		}
		seen[step] = struct{}{}
		repaired, repairErr := repairPiece(file.File, raw, prior, file.Err)
		if repairErr != nil || bytes.Equal(repaired, raw) {
			return reject("no_unambiguous_fragment")
		}
		var location *metadata.SourcePathError
		part := ""
		if errors.As(file.Err, &location) {
			part = location.Path
		}
		// Quote paths so a malformed property cannot inject another process-log line.
		log.Printf("metadata publication: proposed repair from accepted file=%q pointer=%q", file.File, part)
		s.overlay[file.File] = repaired
	}
}

var errAmbiguousPiece = errors.New("no unambiguous metadata fragment to restore")

func repairPiece(file string, raw, prior []byte, cause error) ([]byte, error) {
	if errors.Is(cause, metadata.ErrUnsupportedFormat) {
		return nil, cause
	}
	old, err := jsonutil.ParseObject(prior)
	if err != nil {
		return nil, err
	}
	now, err := jsonutil.ParseObject(raw)
	if err != nil {
		trimmed := bytes.TrimSpace(raw)
		if !json.Valid(raw) || !utf8.Valid(raw) || len(trimmed) > 0 && trimmed[0] != '{' {
			return bytes.Clone(prior), nil
		}
		// Syntactically valid but ambiguous objects (e.g. duplicate names) do not
		// identify which member the author intended to retain.
		return nil, err
	}
	format, err := metadata.SourceFormat(file, now)
	if err != nil {
		return nil, err
	}
	oldFormat, err := metadata.SourceFormat(file, old)
	if err != nil {
		return nil, err
	}
	var pe *metadata.SourcePathError
	if !errors.As(cause, &pe) || !strings.HasPrefix(pe.Path, "/") {
		return nil, errAmbiguousPiece
	}
	if oldFormat != format && !(oldFormat == 2 && format == 1 && pe.Path == "/FormatVersion") {
		return nil, errAmbiguousPiece
	}
	parts := strings.Split(pe.Path[1:], "/")
	if len(parts) > jsonutil.MaxDepth {
		return nil, errAmbiguousPiece
	}
	for i, s := range parts {
		for j := 0; j < len(s); j++ {
			if s[j] == '~' {
				j++
				if j >= len(s) || (s[j] != '0' && s[j] != '1') {
					return nil, errAmbiguousPiece
				}
			}
		}
		parts[i] = strings.ReplaceAll(strings.ReplaceAll(s, "~1", "/"), "~0", "~")
	}
	result, err := restoreMember(now, old, true, parts)
	if err != nil {
		return nil, err
	}
	return json.Marshal(result)
}

func restoreMember(now, prior any, hasPrior bool, parts []string) (any, error) {
	key := parts[0]
	switch n := now.(type) {
	case map[string]any:
		var old any
		var ok bool
		if hasPrior {
			o, compatible := prior.(map[string]any)
			if !compatible {
				return nil, errAmbiguousPiece
			}
			old, ok = o[key]
		}
		current, exists := n[key]
		if len(parts) == 1 {
			if !exists && !ok || exists && ok && reflect.DeepEqual(current, old) {
				return nil, errAmbiguousPiece
			}
			if ok {
				n[key] = old
			} else {
				delete(n, key)
			}
		} else {
			if !exists {
				return nil, errAmbiguousPiece
			}
			v, err := restoreMember(current, old, ok, parts[1:])
			if err != nil {
				return nil, err
			}
			n[key] = v
		}
		return n, nil
	case []any:
		index, err := strconv.Atoi(key)
		if err != nil || index < 0 || strconv.Itoa(index) != key || index >= len(n) {
			return nil, errAmbiguousPiece
		}
		var o []any
		if hasPrior {
			var ok bool
			o, ok = prior.([]any)
			if !ok {
				return nil, errAmbiguousPiece
			}
			// Positions cannot safely identify an item after an insertion or a move
			// across arrays of different lengths. Only a clear append has no prior.
			if len(n) != len(o) && (index < len(o) || len(n) < len(o) || !reflect.DeepEqual(n[:len(o)], o)) {
				return nil, errAmbiguousPiece
			}
		}
		var old any
		present := index < len(o)
		if present {
			old = o[index]
		}
		if len(parts) == 1 {
			if !present {
				return slices.Delete(n, index, index+1), nil
			}
			if reflect.DeepEqual(n[index], old) {
				return nil, errAmbiguousPiece
			}
			n[index] = old
		} else {
			v, err := restoreMember(n[index], old, present, parts[1:])
			if err != nil {
				return nil, err
			}
			n[index] = v
		}
		return n, nil
	default:
		return nil, errAmbiguousPiece
	}
}
