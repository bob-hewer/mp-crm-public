package postgres

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

type queryOrder struct {
	fingerprint [32]byte
	terms       []queryTerm
	privateRank bool
}

type queryTerm struct {
	expression, cast string
	desc             bool
}

type queryPosition struct {
	ID     string
	Values []*string
	Object string `json:"Object,omitempty"` // Cross-object search only.
}

type queryCursor struct {
	Checksum string
	queryPosition
}

const maxCursorBytes = 64 << 10

// This checksum detects damaged positions and mismatched query shapes.
// A client can construct a position. It confers no authority over the selection.
func (o queryOrder) checksum(p queryPosition) string {
	data, _ := json.Marshal(p) // only strings and nullable strings
	sum := sha256.Sum256(append(o.fingerprint[:], data...))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func (o queryOrder) encode(p queryPosition) (string, error) {
	if o.privateRank {
		p.Values = nil
	}
	b, err := json.Marshal(queryCursor{o.checksum(p), p})
	if err != nil {
		return "", err
	}
	if base64.RawURLEncoding.EncodedLen(len(b)) > maxCursorBytes {
		return "", records.ErrQueryTooLarge
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func (o queryOrder) decode(token string) (queryPosition, error) {
	if token == "" {
		return queryPosition{}, nil
	}
	if len(token) > maxCursorBytes {
		return queryPosition{}, records.ErrInvalid
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(token)
	var c queryCursor
	values := len(o.terms)
	if o.privateRank {
		values = 0
	}
	if err != nil || json.Unmarshal(b, &c) != nil || c.Checksum != o.checksum(c.queryPosition) || !records.ValidID(c.ID) || len(c.Values) != values {
		return queryPosition{}, records.ErrInvalid
	}
	return c.queryPosition, nil
}

func (t *recordTx) queryFingerprint(object string, q records.Query) ([sha256.Size]byte, error) {
	// A cursor identifies a position, never an access grant. Validate the query
	// shape and catalog but recompute permissions on every page.
	q.Cursor = ""
	q.Limit = 0
	q.IncludeTotal = false
	return t.cursorFingerprint(object, q)
}

func (t *recordTx) cursorFingerprint(object string, shape any) ([sha256.Size]byte, error) {
	data, err := json.Marshal([]any{t.cat.Digest(), object, t.actor.SubjectID, t.actor.KeyID, shape})
	if err != nil {
		return [sha256.Size]byte{}, records.ErrInvalid
	}
	return sha256.Sum256(data), nil
}

func (t *recordTx) queryOrder(object string, q records.Query, plan *selection) (queryOrder, error) {
	fingerprint, err := t.queryFingerprint(object, q)
	if err != nil {
		return queryOrder{}, err
	}
	// A relation table adds the source object, ID, field and version outside
	// records.Query. Preserve existing cursors for ordinary table reads.
	if len(plan.cursorScope) > 0 {
		fingerprint = sha256.Sum256(append(fingerprint[:], plan.cursorScope...))
	}
	order := queryOrder{fingerprint: fingerprint}
	if plan.manualBoard {
		order.privateRank = true
		order.terms = []queryTerm{{expression: "bp.rank_value", cast: "bigint"}}
		plan.sortKeys = []string{"bp.rank_value::text"}
		return order, nil
	}
	seen := map[string]bool{}
	for _, sort := range q.Sort {
		if seen[sort.Field] {
			return order, records.ErrInvalid
		}
		seen[sort.Field] = true
		term, err := t.sortTerm(object, sort, plan)
		if err != nil {
			return order, err
		}
		order.terms = append(order.terms, term)
		plan.sortKeys = append(plan.sortKeys, "("+term.expression+")::text")
	}
	return order, nil
}

func (t *recordTx) sortTerm(object string, sort records.QuerySort, plan *selection) (queryTerm, error) {
	for _, a := range t.cat.Attributes(object) {
		if a.Key != sort.Field {
			continue
		}
		f := t.defs.Objects[object].Fields[a.Field]
		ft := t.defs.FieldTypes[f.Type]
		if (a.Storage != "column" && a.Kind != "result") || ft.Collection || ft.Relation != "" || !expressions.QueryEnabled(f, "sort") {
			break
		}
		if a.Kind == "result" {
			calc, ok := t.cat.Computation(object, a.Field)
			if !ok {
				break
			}
			plan.usesClock = plan.usesClock || t.cat.UsesClock(object, a.Field)
			a.Kind = calc.Program.Result
		}
		cast := elementCast[a.Kind]
		if cast == "" {
			break
		}
		guard, err := t.visibleAt(object, a, plan.mask, &plan.args)
		if err != nil {
			return queryTerm{}, err
		}
		expr, err := t.queryColumn(object, a, "o")
		if err != nil {
			return queryTerm{}, err
		}
		if guard != "TRUE" {
			expr = "(CASE WHEN " + guard + " THEN " + expr + " END)"
		}
		return queryTerm{expr, cast, sort.Desc}, nil
	}
	return queryTerm{}, records.ErrInvalid
}

// Seek lexicographically. For NULLS LAST a null boundary can only tie;
// every null follows a non-null boundary, including in descending order.
func (o queryOrder) apply(plan *selection, pos queryPosition, limit int) {
	order := make([]string, 0, len(o.terms)+1)
	for _, term := range o.terms {
		direction := " ASC"
		if term.desc {
			direction = " DESC"
		}
		order = append(order, term.expression+direction+" NULLS LAST")
	}
	order = append(order, "o.id ASC")
	if pos.ID != "" {
		after := "o.id > " + addArg(&plan.args, pos.ID) + "::uuid"
		for i := len(o.terms) - 1; i >= 0; i-- {
			term := o.terms[i]
			col := term.expression
			if pos.Values[i] == nil {
				after = "(" + col + " IS NULL AND " + after + ")"
				continue
			}
			arg := addArg(&plan.args, *pos.Values[i]) + "::text::" + term.cast
			cmp := " > "
			if term.desc {
				cmp = " < "
			}
			after = "(" + col + " IS NULL OR " + col + cmp + arg + " OR (" + col + " = " + arg + " AND " + after + "))"
		}
		plan.from += " AND " + after
	}
	plan.from += " ORDER BY " + strings.Join(order, ",") + " LIMIT " + addArg(&plan.args, limit)
}
