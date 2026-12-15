package metadata

// RetypeConfirmation belongs to one administrative request at a pinned
// publication revision. It is never a setting or part of an instance file.
type RetypeConfirmation struct {
	Object       string `json:"object"`
	Field        string `json:"field"`
	From         string `json:"from"`
	To           string `json:"to"`
	Irreversible bool   `json:"irreversible"`
}

// Valid checks the request shape. The migrator matches the entire request
// against the accepted column and proposed program under the schema lock.
func (r RetypeConfirmation) Valid() bool {
	return r.Irreversible && ValidObjectKey(r.Object) && validIdentifier(r.Field, fieldName) &&
		r.From != "" && r.To != "" && r.From != r.To
}
