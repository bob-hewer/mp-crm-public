// Package fieldtypes shares immutable scalar limits between definition
// publication and record values. It has no dependency on a catalog or storage.
package fieldtypes

import "regexp"

const MaxSafeInteger int64 = 1<<53 - 1

var decimalPattern = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`)
var currencyPattern = regexp.MustCompile(`^[A-Z]{3}$`)
var optionPattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,62}$`)

func ValidDecimal(s string) bool  { return len(s) <= 1000 && decimalPattern.MatchString(s) }
func ValidCurrency(s string) bool { return currencyPattern.MatchString(s) }
func ValidOption(s string) bool   { return optionPattern.MatchString(s) }
