package records

import "fmt"

// FieldError contains safe validation details from the published definition. Database errors are never copied here.
type FieldError struct{ Object, ID, Field, Reason string }

func (e *FieldError) Error() string {
	if e.Object != "" {
		return fmt.Sprintf("%s %s: %s: %s", e.Object, e.ID, e.Field, e.Reason)
	}
	return e.Field + ": " + e.Reason
}
func (e *FieldError) Unwrap() error { return ErrInvalid }
